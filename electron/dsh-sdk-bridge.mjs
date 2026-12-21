// Project Fatfish 肥鱼计划 · DSH SDK JSON-RPC 桥
//
// 和 dsh-runner.mjs 的 --json 模式并行的第二条路：
//   spawn  vendor/node/node.exe  vendor/dsh/lib/bin.js  --profile sdk --patch <pet profile>
//   用 @deepseek-ai/dsh-sdk-protocol 的 JsonRpcLineTransport 走 stdio JSON-RPC
//
// 已实测（2026-12-15）：initialize / session/prompt / session.event 全通，
// --patch pet/cordis.patch.yml 生效（人格 + 16 个 pet_* MCP 工具都在）。
//
// 协议（dsh-sdk-protocol 的 d.ts）：
//   initialize      { cwd, provider, model, reasoningEffort?, maxTokens? }
//   session/prompt  { sessionId, contentBlocks: [{ type: "text", text } | { type: "image", data, mimeType }] }
//   通知 session.event { sessionId, event: { type, seq, time, data } }
//   通知 session.status { sessionId, status }
//   反向 approval/request → 回 { outcome: "allowed-once" | "rejected" }

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { checkRuntime, ensureProfile, ensureSkills } from "./dsh-runner.mjs";

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

// 和 dsh-runner 里同一份视觉门禁（两处必须一致 —— 它是行为约束，不是配置）
function visualGate(text, log) {
  try {
    const VISUAL = new RegExp(
      "(看|瞧|瞅|观察|瞄)[^。！？\\n]{0,24}(手|脸|我|屏幕|房间|背后|身上|桌上|样子|什么样|在哪|干嘛|在干什么)|" +
      "我(现在|此刻|这会儿)?[^。！？\\n]{0,8}(在|是|有|穿|拿|戴|坐|站|躺|比|举)|" +
      "有没有(拿|戴|穿|在|带)|" +
      "拿的是?(什么|啥)|" +
      "现在(什么|啥)样"
    );
    if (VISUAL.test(text)) {
      log("[dsh-sdk] 视觉问题 → 已追加 pet_look 强制要求");
      return text +
        "\n\n[系统要求 · 不可跳过] 这句话问的是「此刻的事实」，答案只在画面里。" +
        "你必须先调用 pet_look（或 pet_screenshot）拿到这一秒的图，然后再回答。" +
        "不许用记忆、不许用上下文里之前的图、不许推理。用户会盯着摄像头指示灯 —— " +
        "你没调工具他一眼就知道，你编的答案他也会当场拆穿。";
    }
  } catch (e) { log("[dsh-sdk] 视觉检测失败", String((e && e.message) || e)); }
  return text;
}

/**
 * 走 SDK JSON-RPC 跑一次。
 * 返回结构和 runViaDsh 兼容：{ ok, reply, ms, sessionId?, error?, retryable? }
 */
export async function runViaDshSdk(text, {
  apiKey, home, sessionId, freshSession = false,
  timeoutMs = DEFAULT_TIMEOUT_MS, log = () => {}, onDelta, onStatus,
  provider = "deepseek-official", model = "deepseek-flash", reasoningEffort = "high", maxTokens,
} = {}) {
  const rt = checkRuntime();
  if (!rt.ok) return { ok: false, reply: "", ms: 0, error: "内置 Agent 缺文件：" + rt.missing.join("、") };
  if (!apiKey) return { ok: false, reply: "", ms: 0, error: "还没填 DSH 的 API Key（设置 → DSH API Key）" };

  const prof = ensureProfile(home);
  if (!prof.ok) return { ok: false, reply: "", ms: 0, error: prof.error };
  try {
    const sk = ensureSkills(home);
    if (sk && sk.copied) log("[dsh-sdk] 同步技能 " + sk.copied + " 个文件");
  } catch {}

  const sessFile = path.join(home, "session.txt");
  let sid = String(sessionId || "").trim();
  let fromFile = false;
  if (!sid && !freshSession) {
    try { if (fs.existsSync(sessFile)) { sid = fs.readFileSync(sessFile, "utf8").trim(); if (sid) fromFile = true; } } catch {}
  }
  if (freshSession) sid = "sdk-" + Date.now();
  if (!sid) sid = "sdk-" + Date.now();

  const prompt = visualGate(text, log);
  const dshCwd = path.dirname(path.dirname(rt.bin));   // vendor/dsh（--patch 里 ../pet-mcp 的相对基准）

  // 载入协议包（路径运行时才知道：开发在 vendor/dsh/node_modules，打包在 resources/dsh/node_modules）
  const protoPath = path.join(dshCwd, "node_modules", "@deepseek-ai", "dsh-sdk-protocol", "lib", "index.js");
  if (!fs.existsSync(protoPath)) return { ok: false, reply: "", ms: 0, error: "找不到 dsh-sdk-protocol：" + protoPath };
  const { JsonRpcLineTransport } = await import(pathToFileURL(protoPath).href);

  const args = [rt.bin, "--profile", "sdk", "--patch", rt.prof];
  const t0 = Date.now();

  const child = spawn(rt.nodeExe, args, {
    cwd: dshCwd,
    env: {
      ...process.env,
      DSH_HOME: home,
      DEEPSEEK_API_KEY: apiKey,
      PATH: path.dirname(rt.nodeExe) + ";" + (process.env.PATH || process.env.Path || ""),
    },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const tp = new JsonRpcLineTransport(child.stdout, child.stdin);
  tp.start();

  let reply = "";
  let err = "";
  let gotSession = sid;
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => { err += String(d); });

  return await new Promise((resolve) => {
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      try { clearTimeout(timer); } catch {}
      try { clearIdle(); } catch {}
      try { tp.close(); } catch {}
      try { child.kill(); } catch {}
      resolve(r);
    };

    const IDLE_LIMIT_MS = 120 * 1000;
    let lastEvAt = Date.now();
    const idleTimer = setInterval(() => {
      if (settled) return;
      if (Date.now() - lastEvAt > IDLE_LIMIT_MS) {
        log("[dsh-sdk] 卡住了", Math.round((Date.now() - lastEvAt) / 1000) + " 秒没事件");
        finish({ ok: false, reply: reply.trim(), ms: Date.now() - t0, sessionId: gotSession,
          error: "卡住了 —— 很长时间没有任何进展（可能是网络请求挂了）" });
      }
    }, 10000);
    const clearIdle = () => clearInterval(idleTimer);

    const timer = setTimeout(() => {
      log("[dsh-sdk] 超时", Math.round(timeoutMs / 1000) + "秒");
      finish({ ok: false, reply: reply.trim(), ms: Date.now() - t0, sessionId: gotSession, error: "超时" });
    }, timeoutMs);

    child.on("error", (e) => {
      finish({ ok: false, reply: "", ms: Date.now() - t0, error: "起不来：" + String((e && e.message) || e).slice(0, 200), sdkFailed: true });
    });
    child.on("exit", (code) => {
      if (settled) return;
      const ms = Date.now() - t0;
      const r = reply.trim();
      if (code === 0 && r) {
        log("[dsh-sdk] 完成", ms + "ms", r.length + " 字");
        return finish({ ok: true, reply: r, ms, sessionId: gotSession });
      }
      const tail = String(err).split("\n").map((l) => l.trim()).filter(Boolean).slice(-3).join(" | ");
      log("[dsh-sdk] 失败", "exit=" + code, tail.slice(0, 200));
      finish({ ok: false, reply: r, ms, sessionId: gotSession, retryable: /Content Exists Risk|content_filter|risk/i.test(err),
        error: tail.slice(0, 300) || ("退出码 " + code), sdkFailed: !/Content Exists Risk|content_filter|risk/i.test(err) });
    });

    tp.onNotification((method, params) => {
      lastEvAt = Date.now();
      if (method === "session.event" && params && params.event) {
        const ev = params.event;
        const d = ev.data || {};
        if (params.sessionId) gotSession = String(params.sessionId);

        if (ev.type === "turn/start") {
          if (onStatus) try { onStatus({ phase: "turn_start", turn: d.turn }); } catch {}
        } else if (ev.type === "step/start") {
          if (onStatus) try { onStatus({ phase: "step_start", turn: d.turn, step: d.step }); } catch {}
        } else if (ev.type === "step/end") {
          if (onStatus) try { onStatus({ phase: "step_end", turn: d.turn, step: d.step, usage: d.usage }); } catch {}
        } else if (ev.type === "assistant/message") {
          const msg = d.message || {};
          const content = Array.isArray(msg.content) ? msg.content : [];
          for (const c of content) {
            if (!c || typeof c !== "object") continue;
            if (c.type === "reasoning" && c.text) {
              if (onStatus) try { onStatus({ phase: "thinking", text: String(c.text).slice(0, 200) }); } catch {}
            } else if (c.type === "text" && c.text) {
              reply += c.text;
              if (typeof onDelta === "function") try { onDelta(c.text); } catch {}
            }
          }
        } else if (ev.type === "turn/end") {
          if (onStatus) try { onStatus({ phase: "turn_end", turn: d.turn, reason: d.reason }); } catch {}
          // 写回 session 供下次复用
          try {
            fs.mkdirSync(home, { recursive: true });
            fs.writeFileSync(sessFile, gotSession, "utf8");
          } catch {}
          const kind = d && d.reason && d.reason.kind;
          const r = reply.trim();
          if (r) {
            log("[dsh-sdk] 完成", (Date.now() - t0) + "ms", r.length + " 字", "kind=" + (kind || "?"));
            return finish({ ok: true, reply: r, ms: Date.now() - t0, sessionId: gotSession });
          }
          return finish({ ok: false, reply: "", ms: Date.now() - t0, sessionId: gotSession,
            error: "这一轮没说出一句话（turn/end kind=" + (kind || "?") + "）" });
        }
      } else if (method === "session.status" && params && params.sessionId) {
        gotSession = String(params.sessionId);
      }
    });

    // 反向请求（server → client）。
    // 说明：vendor/dsh 0.2.1-rc.2 的 dsh-sdk-jsonrpc-server 里没有 approval/question 的代码
    //   （全文件 approval 0 次、question 0 次；.notify( 4 次、.request( 0 次）—— 目前不会来请求。
    //   这两条是 dsh-sdk-client 0.2.2-rc.1 才带的（它里面有 onUserQuestion / approval 相关逻辑）。
    // 这里先接上、宽容回：将来 server 真发了（升版本 / 换成 0.2.2）也不会把它搞崩。
    tp.onRequest(async (method, params) => {
      log("[dsh-sdk] 反向请求", method, JSON.stringify(params || {}).slice(0, 120));
      if (method === "approval/request") return { outcome: "allowed-once" };
      return {};
    });

    (async () => {
      try {
        const initParams = { cwd: dshCwd, provider, model, reasoningEffort };
        if (typeof maxTokens === "number") initParams.maxTokens = maxTokens;
        const init = await tp.request("initialize", initParams);
        log("[dsh-sdk] initialize OK", JSON.stringify(init && init.serverInfo || {}).slice(0, 120));
        // 已存在的 id（session.txt 读的、或 warmOnce 显式传的）：
        //   session/prompt 建新会报 "already exists" —— 必须先 session/resume 接上。
        // 不存在的 id：resume 会报错，忽略，直接 prompt（自动新建）。
        if (!freshSession && sid) {
          try {
            await tp.request("session/resume", { sessionId: sid });
            log("[dsh-sdk] 已恢复旧会话 " + sid);
          } catch (e) {
            log("[dsh-sdk] 无此旧会话（" + String((e && e.message) || e).slice(0, 60) + "）→ 直接 prompt");
          }
        }
        // prompt：万一还是 already exists（并发/竞态），换一个全新 id 重试一次
        try {
          await tp.request("session/prompt", { sessionId: sid, contentBlocks: [{ type: "text", text: prompt }] });
        } catch (e) {
          if (/already exists/i.test(String((e && e.message) || e))) {
            sid = "sdk-" + Date.now();
            log("[dsh-sdk] already exists → 换新 id " + sid);
            await tp.request("session/prompt", { sessionId: sid, contentBlocks: [{ type: "text", text: prompt }] });
          } else throw e;
        }
        log("[dsh-sdk] session/prompt 已发 sid=" + sid);
      } catch (e) {
        const msg = String((e && e.message) || e).slice(0, 300);
        log("[dsh-sdk] 请求失败", msg);
        // sdkFailed: 协议级失败（initialize/session 抛错）→ 上层可回退到 --json 路径
        finish({ ok: false, reply: reply.trim(), ms: Date.now() - t0, sessionId: gotSession, error: msg, sdkFailed: true });
      }
    })();
  });
}
