// Project Fatfish 肥鱼计划 · MCP 客户端
//
// MCP = Model Context Protocol，JSON-RPC 2.0 之上的工具协议。
// 支持两种 transport：
//   stdio  —— spawn 一个子进程，消息走 stdin/stdout，一行一个 JSON
//   http   —— Streamable HTTP，POST 到 endpoint，响应可能是 JSON 或 SSE
//
// 设计取舍：
//   · 不引第三方库。协议本身简单，多一个依赖多一份 asar 体积和 ABI 风险。
//   · 工具的完整 schema 直接透传给模型（inputSchema 本来就是 JSON Schema）。
//   · 工具名加前缀 mcp__<server>__<tool>，避免和内置 shell/click 撞名。
//   · 连不上/握手失败的 server 记进 errors，不影响其他 server，更不影响桌宠启动。

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PROTOCOL_VERSION = "2024-11-05";
const CLIENT_INFO = { name: "dafeiyu-deskpet", version: "0.4.5" };
const CALL_TIMEOUT_MS = 60000;

/** 一行一个 JSON 的分帧器 */
function makeLineReader(onMessage) {
  let buf = "";
  return (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        onMessage(JSON.parse(line));
      } catch {
        // 不是 JSON 的行（子进程的日志）直接丢，别污染协议
      }
    }
  };
}

/** 一个 stdio 或 http 的 MCP 连接 */
class McpConnection {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log;
    this.name = String(cfg.name || "unnamed");
    this.seq = 1;
    this.pending = new Map();
    this.tools = [];
    this.child = null;
    this.sessionId = "";
    this.error = "";
  }

  request(method, params) {
    const id = this.seq++;
    const msg = { jsonrpc: "2.0", id, method, params: params || {} };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("MCP 请求超时：" + method + "（" + CALL_TIMEOUT_MS + "ms）"));
      }, CALL_TIMEOUT_MS);

      this.pending.set(id, { resolve, reject, timer });

      this.send(msg).catch((e) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      });
    });
  }

  notify(method, params) {
    const msg = { jsonrpc: "2.0", method, params: params || {} };
    this.send(msg).catch(() => {});
  }

  async send(msg) {
    if (this.cfg.transport === "stdio") {
      if (!this.child || !this.child.stdin.writable) throw new Error("stdio 通道已关闭");
      this.child.stdin.write(JSON.stringify(msg) + "\n");
      return;
    }

    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.cfg.headers || {}),
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;

    const r = await fetch(this.cfg.url, {
      method: "POST",
      headers,
      body: JSON.stringify(msg),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });

    const sid = r.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    const ct = String(r.headers.get("content-type") || "");
    const body = await r.text();

    if (ct.includes("text/event-stream")) {
      for (const line of body.split("\n")) {
        const t = line.trim();
        if (!t.startsWith("data:")) continue;
        const payload = t.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try { this.handle(JSON.parse(payload)); } catch {}
      }
      return;
    }

    try { this.handle(JSON.parse(body)); } catch {}
  }

  handle(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.id != null && this.pending.has(msg.id)) {
      const { resolve, reject, timer } = this.pending.get(msg.id);
      clearTimeout(timer);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(String((msg.error && msg.error.message) || "MCP 错误")));
      else resolve(msg.result);
    }
  }

  async connect() {
    if (this.cfg.transport === "stdio") {
      const cmd = String(this.cfg.command || "");
      if (!cmd) throw new Error("stdio 缺少 command");
      const args = Array.isArray(this.cfg.args) ? this.cfg.args.map(String) : [];
      const env = { ...process.env, ...(this.cfg.env || {}) };

      // Windows 上 npx / npm 是 .cmd 批处理，直接 spawn 会 ENOENT；
      // 但 shell:true + args 数组会让 args 不被转义（Node 自己会警告），有注入面。
      // 折中：只在真的需要 shell 时（.cmd/.bat/无扩展名的 npm 系列）走 shell，
      // 并且把 args 手工转义后拼进一个字符串，不把数组交给 shell。
      const isWin = process.platform === "win32";
      const bare = cmd.replace(/^.*[\\/]/, "");
      const needShell = isWin && (/.(cmd|bat)$/i.test(bare) || /^(npx|npm|pnpm|yarn)$/i.test(bare));

      const quoteWin = (s) => {
        const t = String(s);
        return /[\s"]/.test(t) ? '"' + t.replace(/"/g, '\\"') + '"' : t;
      };

      if (needShell) {
        const line = [cmd, ...args].map(quoteWin).join(" ");
        this.child = spawn(line, {
          env,
          stdio: ["pipe", "pipe", "pipe"],
          shell: true,
          windowsHide: true,
        });
      } else {
        this.child = spawn(cmd, args, {
          env,
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
          windowsHide: true,
        });
      }

      this.child.stdout.setEncoding("utf8");
      this.child.stdout.on("data", makeLineReader((m) => this.handle(m)));
      this.child.stderr.setEncoding("utf8");
      this.child.stderr.on("data", (d) => {
        const s = String(d).trim();
        if (s) this.log("[mcp]", this.name, "stderr:", s.slice(0, 200));
      });
      this.child.on("exit", (code) => {
        this.error = "子进程退出 " + code;
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error("MCP 子进程退出"));
        }
        this.pending.clear();
      });
    } else if (this.cfg.transport === "http") {
      if (!this.cfg.url) throw new Error("http 缺少 url");
    } else {
      throw new Error("不认识的 transport：" + this.cfg.transport);
    }

    const init = await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    });
    this.notify("notifications/initialized", {});

    const list = await this.request("tools/list", {});
    this.tools = Array.isArray(list && list.tools) ? list.tools : [];

    return {
      name: this.name,
      protocolVersion: init && init.protocolVersion,
      serverInfo: init && init.serverInfo,
      tools: this.tools,
    };
  }

  async callTool(toolName, args) {
    const r = await this.request("tools/call", {
      name: toolName,
      arguments: args || {},
    });

    const parts = [];
    for (const c of (r && r.content) || []) {
      if (!c || typeof c !== "object") continue;
      if (c.type === "text") parts.push(String(c.text || ""));
      else if (c.type === "image") parts.push("[图片 " + String(c.mimeType || "") + "，已省略]");
      else if (c.type === "resource") parts.push("[资源 " + String((c.resource && c.resource.uri) || "") + "]");
    }
    const text = parts.join("\n").trim() || "（工具没有返回正文）";
    return { isError: !!(r && r.isError), text };
  }

  close() {
    try { if (this.child) this.child.kill(); } catch {}
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("MCP 已关闭"));
    }
    this.pending.clear();
  }
}

export function makeMcpHub({ cfgPath, log = () => {} } = {}) {
  const conns = new Map();
  const errors = [];

  const readCfg = () => {
    try {
      if (!fs.existsSync(cfgPath)) return { servers: [] };
      const j = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      return { servers: Array.isArray(j.servers) ? j.servers : [] };
    } catch (e) {
      log("[mcp] 配置读取失败", String((e && e.message) || e));
      return { servers: [] };
    }
  };

  const ensureSample = () => {
    try {
      if (fs.existsSync(cfgPath)) return;
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      const sample = {
        _readme: [
          "MCP 服务器配置。改完重启桌宠生效。",
          "transport=stdio 时填 command/args/env；transport=http 时填 url/headers。",
          "enabled 默认全关，确认要用的再打开。",
          "headers 里的 " + "${ENV_VAR} 会从环境变量或 mcp.env 里取。",
        ],
        servers: [
          {
            name: "filesystem",
            transport: "stdio",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "C:\\Users\\Public\\Documents"],
            enabled: false,
          },
          {
            name: "github",
            transport: "http",
            url: "https://api.githubcopilot.com/mcp/",
            headers: {
              "X-MCP-Readonly": "true",
              "X-MCP-Toolsets": "context,repos,issues,pull_requests",
              Authorization: "Bearer ${GITHUB_TOKEN}",
            },
            enabled: false,
          },
        ],
      };
      fs.writeFileSync(cfgPath, JSON.stringify(sample, null, 2), "utf8");
      log("[mcp] 已生成示例配置", cfgPath);
    } catch (e) {
      log("[mcp] 写示例配置失败", String((e && e.message) || e));
    }
  };

  const expandEnv = (obj) => {
    if (!obj || typeof obj !== "object") return obj;
    const envFile = path.join(path.dirname(cfgPath), "mcp.env");
    let fileEnv = {};
    try {
      if (fs.existsSync(envFile)) {
        for (const line of fs.readFileSync(envFile, "utf8").split("\n")) {
          const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
          if (m) fileEnv[m[1]] = m[2].replace(/^["']|["']$/g, "");
        }
      }
    } catch {}
    const out = {};
    const re = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== "string") { out[k] = v; continue; }
      out[k] = v.replace(re, (_, name) => process.env[name] || fileEnv[name] || "");
    }
    return out;
  };

  const api = {
    errors,

    async load() {
      ensureSample();
      const cfg = readCfg();
      const todo = cfg.servers.filter((s) => s && s.enabled);

      for (const s of todo) {
        const name = String(s.name || "");
        if (!name) { errors.push("有个 server 没写 name，跳过"); continue; }
        if (conns.has(name)) continue;

        const c = new McpConnection({ ...s, headers: expandEnv(s.headers) }, log);
        try {
          const info = await c.connect();
          conns.set(name, c);
          log("[mcp] 连上", name, "·", info.tools.length + " 个工具 ·",
            (info.serverInfo && info.serverInfo.name) || "?");
        } catch (e) {
          const msg = name + ": " + String((e && e.message) || e).slice(0, 160);
          errors.push(msg);
          log("[mcp] 连接失败", msg);
          try { c.close(); } catch {}
        }
      }

      return { connected: conns.size, errors: errors.slice() };
    },

    allTools() {
      const out = [];
      for (const [server, c] of conns) {
        for (const t of c.tools) {
          const tool = String((t && t.name) || "");
          if (!tool) continue;
          out.push({
            fullName: "mcp__" + server + "__" + tool,
            server,
            tool,
            description: String((t && t.description) || "").slice(0, 400),
            schema: (t && t.inputSchema) || { type: "object", properties: {} },
          });
        }
      }
      return out;
    },

    async call(fullName, args) {
      const s = String(fullName || "");
      if (!s.startsWith("mcp__")) return { isError: true, text: "不是 MCP 工具名：" + s.slice(0, 60) };
      const rest = s.slice(5);
      const i = rest.indexOf("__");
      if (i < 0) return { isError: true, text: "工具名格式应为 mcp__<server>__<tool>" };
      const server = rest.slice(0, i);
      const tool = rest.slice(i + 2);
      const c = conns.get(server);
      if (!c) return { isError: true, text: "没有连上这个 MCP server：" + server };
      try {
        return await c.callTool(tool, args);
      } catch (e) {
        return { isError: true, text: "MCP 调用失败：" + String((e && e.message) || e).slice(0, 200) };
      }
    },

    status() {
      return {
        cfgPath,
        servers: [...conns].map(([name, c]) => ({
          name, transport: c.cfg.transport, tools: c.tools.length, error: c.error || "",
        })),
        errors: errors.slice(),
      };
    },

    close() {
      for (const [, c] of conns) { try { c.close(); } catch {} }
      conns.clear();
    },
  };

  return api;
}
