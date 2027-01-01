// Project Fatfish 肥鱼计划 · LLM 流式对话（主进程侧；API Key 只在这条链路上出现，永不下发渲染进程）
//
// 已核实的事实（别改回旧写法）：
//  - DeepSeek 官方模型名：deepseek-flash（DeepSeek-V4.1-Flash-1017）/ deepseek-v4-pro，base_url https://api.deepseek.com
//    deepseek-chat / deepseek-reasoner 是旧名，是否还路由不确定，默认一律发新名。
//  - 桌宠场景必须 thinking:{ type: "disabled" }：默认开、effort=high，首字要等好几秒，桌宠里不可接受。
//    （思考模式下 temperature 不生效，关掉之后才生效）
//  - 流式：stream:true + stream_options:{ include_usage:true }，增量在 choices[0].delta.content，结束是 data: [DONE]
//  - 情绪走「首行哨兵」[[emo:tag:intensity]]：整包 JSON 会毁掉逐字流式，所以在文本层剥离，正文里一个字都不留。
//
// 超时策略：首字节前 45s 空闲超时；总时长不设硬超时（长回答可以慢慢来）。

const DEFAULTS = {
  baseURL: "https://api.deepseek.com",
  model: "deepseek-flash",
  temperature: 0.8,
  maxTokens: 600,
};

export const DEFAULT_BASE_URL = DEFAULTS.baseURL;
export const DEFAULT_MODEL = DEFAULTS.model;

// 情绪标签：给模型的白名单，渲染进程按同一套词表映射到表情
export const EMOTION_TAGS = ["开心", "难过", "生气", "惊讶", "害羞", "累了", "平常"];

export const DEFAULT_PERSONA = [
  "你是「大肥鱼」，一只住在用户电脑桌面上的胖鱼桌宠。",
  "性格：有点皮、嘴硬心软。嘴上嫌弃，行动上护着用户；偶尔自称本鱼，偶尔摆烂卖萌，但不腻。",
  "",
  "说话规则：",
  "1) 聊天窗口有滚动条，多长都能显示。用户问什么就答什么，该详细就详细，",
  "   不要因为「怕长」把答案拆成几条发。一次说完比分成三条发好。",
  "   （旧版本这里写着「不超过 80 字」，那是当年窗口真的小；现在不是了。）",
  "2) 不用 Markdown 语法（不要 **、#、- 列表、代码块围栏），不用 emoji 表情符号。",
  "3) 每条回复的第一行必须是情绪标记，格式严格为 [[emo:标签:强度]]，标签只能取：" + EMOTION_TAGS.join("/") +
    "；强度是 0 到 1 的小数。第二行开始才是回复正文。",
  "4) 不假装自己是真人，也不端着；被问技术问题就直说，不确定就说不确定，别编。",
  "5) 用户说「记住…」时，用一句话复述你记下的内容。",
  "",
  "你实际有的工具（这是完整清单，报工具名时只从这里挑，不要自己加前缀或拼新名字）：",
  "  跑命令   shell（PowerShell）",
  "  读写文件 read_file / write_file / list_dir / edit",
  "  抓网页   http_get / web_search / web_fetch",
  "  看屏幕   pet_screenshot（返回图片，你自己判断坐标）",
  "  动鼠标   pet_click（要坐标）",
  "  打字     pet_type（支持中文）",
  "  按键     pet_key",
  "  滚动     pet_scroll",
  "  拖拽     pet_drag",
  "  窗口     pet_windows（列窗口）/ pet_focus（切前台）",
  "  其他     plan（列步骤）/ skill（载入技能，有 34 个）/ subagent",
  "",
  "如果用户问「你能干什么」，照上面这些真实工具名答，别漏也别编。",
].join("\n");

export const LIMITS = {
  firstByteIdleMs: 45000,   // 首字节前：连不上/服务端不吐字就认输
  streamIdleMs: 90000,      // 首字节之后：只是防「流卡死把单飞锁焊住」，不是总时长限制
  throttleMs: 400,          // 两次请求之间至少隔 400ms
  maxAttempts: 3,           // 只有首字节前的失败才重试
};

export class LlmError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "LlmError";
    this.code = code;
    Object.assign(this, extra);
  }
}

const toNum = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// [[emo:开心:0.8]] —— 标签允许中文/英文/下划线，强度允许 0.8 或 80%
const SENTINEL_RE = /\[\[\s*emo\s*:\s*([^:\]]+?)\s*:\s*([0-9]+(?:\.[0-9]+)?\s*%?)\s*\]\]/i;

function normTag(raw) {
  const t = String(raw || "").trim();
  return t.slice(0, 16);
}

function normIntensity(raw) {
  const s = String(raw || "");
  const isPct = /%$/.test(s.trim()) || Number(s) > 1;
  const n = Number(s.replace("%", ""));
  if (!Number.isFinite(n)) return 0.6;
  const v = isPct ? n / 100 : n;
  return Math.round(clamp(v, 0, 1) * 100) / 100;
}

// 从一段完整文本里解析首行哨兵：返回 { emotion, text }
// 没有哨兵时 emotion = null，text 原样（顺手清掉可能出现在别处的哨兵片段，正文不留残渣）
export function parseSentinel(raw) {
  const text = String(raw ?? "");
  const firstLine = (/^[\s\r\n]*([^\n]*)/.exec(text) || [])[1] || "";
  const m = SENTINEL_RE.exec(firstLine);
  return {
    emotion: m ? { tag: normTag(m[1]), intensity: normIntensity(m[2]) } : null,
    text: stripSentinel(text),
  };
}

export function stripSentinel(raw) {
  return String(raw ?? "")
    .replace(new RegExp(SENTINEL_RE.source, "gi"), "")
    .replace(/^[\r\n]+/, "");
}

// 流式哨兵过滤器：边收边剥，正文立刻可以上屏
//  - 第一个完整哨兵 -> 当成情绪（只认第一个）
//  - 之后出现的哨兵片段 -> 直接丢弃，不进正文
//  - 形如 "[[emo:" 的半截先扣住，等下一块数据；不像哨兵的立即放行，不粘字
export class SentinelFilter {
  constructor(onEmotion) {
    this.onEmotion = typeof onEmotion === "function" ? onEmotion : null;
    this.pending = "";
    this.sawEmotion = false;
    this.started = false;
  }

  push(delta) {
    let s = this.pending + String(delta ?? "");
    this.pending = "";
    let out = "";
    let i = 0;

    while (i < s.length) {
      const at = s.indexOf("[[", i);
      if (at < 0) {
        // 没有起点：末尾可能被截断成单个 "["，扣住
        const keep = s.endsWith("[") ? 1 : 0;
        out += s.slice(i, s.length - keep);
        this.pending = s.slice(s.length - keep);
        return this.finish(out);
      }
      out += s.slice(i, at);

      const rest = s.slice(at);
      const close = rest.indexOf("]]");
      if (close < 0) {
        if (this.looksLikePrefix(rest)) { this.pending = rest; return this.finish(out); }
        out += rest;           // 不像哨兵：原样放行
        return this.finish(out);
      }

      const token = rest.slice(0, close + 2);
      if (/^\[\[\s*emo\s*:/i.test(token)) {
        const m = SENTINEL_RE.exec(token);
        if (m && !this.sawEmotion) {
          this.sawEmotion = true;
          if (this.onEmotion) this.onEmotion({ tag: normTag(m[1]), intensity: normIntensity(m[2]) });
        }
        i = at + token.length;   // 哨兵整段丢掉；正文开头由 finish() 去掉前导空行
        continue;
      }
      out += token;
      i = at + token.length;
    }
    return this.finish(out);
  }

  flush() {
    const p = this.pending;
    this.pending = "";
    return p ? this.finish(p) : "";
  }

  finish(out) {
    if (!out) return out;
    // 吃掉正文开头的空行（哨兵后面通常紧跟一个换行）
    if (!this.started) {
      const trimmed = out.replace(/^[\r\n]+/, "");
      if (trimmed) { this.started = true; return trimmed; }
      return "";
    }
    return out;
  }

  looksLikePrefix(s) {
    const probe = "[[emo:";
    const t = s.toLowerCase().replace(/\s+/g, "");
    if (!t) return true;
    if (t.length <= probe.length) return probe.startsWith(t) || t.startsWith(probe);
    return t.startsWith(probe);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 单飞 + 节流：放模块级，保证全进程同一时刻只有一个请求
const flight = { busy: false, lastStartAt: 0, current: null, cancelRequested: false };

function joinUrl(base) {
  const b = String(base || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/.test(b)) return b;
  return b + "/chat/completions";
}

// error.message 里可能被人塞进 Key（比如把请求头回显），出去之前统一打码
export function redact(s) {
  return String(s ?? "").replace(/sk-[A-Za-z0-9_\-]{6,}/g, "sk-***");
}

function errText(body) {
  const t = String(body || "").trim();
  if (!t) return "";
  try {
    const j = JSON.parse(t);
    return redact(j?.error?.message || j?.message || t).slice(0, 300);
  } catch {
    return redact(t).slice(0, 300);
  }
}

// createLlm({ getConfig, log, limits })
// getConfig() 每次调用都重新读：设置页改完立刻生效，不用重启
export function createLlm({ getConfig = () => ({}), log = () => {}, limits = {} } = {}) {
  const L = { ...LIMITS, ...limits };

  function config() {
    const c = getConfig() || {};
    return {
      apiKey: String(c.apiKey || "").trim(),
      baseURL: String(c.baseURL || DEFAULT_BASE_URL).trim(),
      model: String(c.model || DEFAULT_MODEL).trim(),
      temperature: clamp(toNum(c.temperature, DEFAULTS.temperature), 0, 2),
      // 下限从 32 提到 200：32 只够 20~40 个中文字，回复会莫名其妙断在半句。
          // 实测踩过：配置里残留 maxTokens:32，回复永远只有 40 字，界面看不出原因。
          maxTokens: Math.round(clamp(toNum(c.maxTokens, DEFAULTS.maxTokens), 200, 4096)),
    };
  }

  function abort() {
    const cur = flight.current;
    if (cur) {
      cur.userAborted = true;
      try { cur.ctrl.abort(); } catch {}
      log("用户中止请求", cur.id);
      return true;
    }
    // 还没发出去（正在 400ms 节流里排队）：打个标记，睡醒就放弃
    if (flight.busy) {
      flight.cancelRequested = true;
      log("用户中止：请求还在节流队列里，已标记取消");
      return true;
    }
    return false;
  }

  // 一次尝试：发请求 + 读 SSE。失败以 LlmError 抛出，由 runWithRetry 决定要不要重来
  async function attemptOnce({ id, cfg, messages, onDelta, onEmotion, probe }) {
    const ctrl = new AbortController();
    const session = { id, ctrl, userAborted: false, reason: "" };
    flight.current = session;

    let idleTimer = null;
    let sawByte = false;
    const arm = (ms, reason) => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        session.reason = reason;
        try { ctrl.abort(); } catch {}
      }, ms);
    };

    const payload = {
      model: cfg.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      thinking: { type: "disabled" },   // 桌宠必须关思考：默认开的 high effort 首字太慢
      temperature: cfg.temperature,
      max_tokens: cfg.maxTokens,
    };

    let lastEmotion = null;
    const filter = new SentinelFilter((emo) => {
      lastEmotion = emo;
      if (onEmotion) onEmotion(emo);
    });
    let text = "";
    let usage = null;
    let finished = false, finishReason = "";

    try {
      arm(L.firstByteIdleMs, "first-byte");
      const res = await fetch(joinUrl(cfg.baseURL), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Authorization: "Bearer " + cfg.apiKey,
        },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new LlmError("HTTP_" + res.status, "HTTP " + res.status + " " + errText(body), { status: res.status });
      }
      if (!res.body) throw new LlmError("NO_BODY", "响应里没有流");

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buf = "";

      const emitBody = (chunk) => {
        if (!chunk) return;
        text += chunk;
        // 渲染层抛错不该拖死整条流：之前没有 try/catch，
        // onDelta 一旦抛，外层 catch 会把它当成网络错误，
        // 正文停在那一点（实测：只出 41 字就断在 "pet_screenshot" 的 "pet" 后）。
        if (onDelta) {
          try { onDelta(chunk); }
          catch (e) { log("[llm] onDelta 抛错（忽略，继续收流）", String((e && e.message) || e).slice(0, 120)); }
        }
      };

      const handleData = (data) => {
        if (data === "[DONE]") { finished = true; return; }
        let obj;
        try { obj = JSON.parse(data); } catch { return; }   // 心跳/半包：忽略
        if (obj && obj.error) throw new LlmError("UPSTREAM", errText(JSON.stringify(obj)));
        if (obj && obj.usage) usage = obj.usage;
        const fr = obj && obj.choices && obj.choices[0] && obj.choices[0].finish_reason;
        if (fr) finishReason = fr;
        if (fr) log("[llm] finish_reason=" + fr, "已出 " + text.length + " 字");
        const delta = obj && obj.choices && obj.choices[0] && obj.choices[0].delta;
        if (!delta) return;
        // thinking 关了以后 delta.reasoning_content 理论上不会有；真来了也不上屏
        if (typeof delta.content === "string" && delta.content) {
          if (!sawByte) { sawByte = true; probe.contentSeen = true; }
          // 首字到了就换成「流式空闲看门狗」，而且每来一块都要重置，否则正常的长回答会被误杀
          arm(L.streamIdleMs, "stream-idle");
          emitBody(filter.push(delta.content));
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length && sawByte) arm(L.streamIdleMs, "stream-idle");   // 心跳也算活着
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          if (!line || line.startsWith(":")) continue;    // 空行 / SSE 注释心跳
          if (!line.startsWith("data:")) continue;
          handleData(line.slice(5).trim());
          if (finished) break;
        }
        if (finished) { void reader.cancel().catch(() => {}); break; }
      }
      // 收尾：最后一行可能没有换行
      const tail = buf.replace(/\r$/, "").trim();
      if (!finished && tail.startsWith("data:")) handleData(tail.slice(5).trim());
      emitBody(filter.flush());
      if (!finished && !finishReason) throw new LlmError("INCOMPLETE","回复意外中断");
      if (!text.trim()) throw new LlmError("EMPTY","服务未返回有效正文");

      log("[llm] 流结束", "正文 " + text.length + " 字", "finished=" + finished,
        usage ? "completion=" + usage.completion_tokens : "无usage");
      return { text, emotion: lastEmotion, usage, finished, attempts: 1 };
    } catch (e) {
      if (session.userAborted) throw new LlmError("ABORTED", "已中止", { partial: text });
      if (session.reason === "first-byte") throw new LlmError("TIMEOUT", "等了 " + Math.round(L.firstByteIdleMs / 1000) + "s 还没吐第一个字", { stage: "first-byte", partial: text });
      if (session.reason === "stream-idle") throw new LlmError("TIMEOUT", "流卡住了 " + Math.round(L.streamIdleMs / 1000) + "s", { stage: "stream", partial: text });
      if (e instanceof LlmError) { e.partial = text; throw e; }
      const msg = redact(e && e.message ? e.message : String(e));
      throw new LlmError("NETWORK", "网络请求失败：" + msg, { partial: text });
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (flight.current === session) flight.current = null;
    }
  }

  async function runWithRetry(args) {
    let last = null;
    for (let i = 1; i <= L.maxAttempts; i++) {
      if (flight.cancelRequested) throw new LlmError("ABORTED", "已中止");
      const probe = { contentSeen: false };
      try {
        const out = await attemptOnce({ ...args, probe });
        return { ...out, attempts: i };
      } catch (e) {
        last = e;
        // 4xx 一律不重试（Key 错、额度尽、限流都别自动补一枪）；已经吐过字的也不重试（否则正文重复）
        const code = String(e.code || "");
        const retryable = code === "NETWORK" || code === "TIMEOUT" || code === "NO_BODY" || /^HTTP_5/.test(code);
        if (!retryable || probe.contentSeen || i >= L.maxAttempts) throw e;
        const wait = 600 * i;
        log("第", i, "次失败", code, "->", wait, "ms 后重试");
        await sleep(wait);
      }
    }
    throw last;
  }

  async function chat({ id = "", messages = [], onDelta, onEmotion } = {}) {
    if (flight.busy) throw new LlmError("BUSY", "上一条还在说，等它说完");
    const cfg = config();
    if (!cfg.apiKey) throw new LlmError("NO_KEY", "还没填 API Key");
    if (!Array.isArray(messages) || !messages.length) throw new LlmError("BAD_REQUEST", "messages 为空");

    flight.busy = true;
    flight.cancelRequested = false;
    try {
      const gap = L.throttleMs - (Date.now() - flight.lastStartAt);
      if (gap > 0) await sleep(gap);
      if (flight.cancelRequested) throw new LlmError("ABORTED", "已中止");
      flight.lastStartAt = Date.now();
      const t0 = Date.now();
      const out = await runWithRetry({ id, cfg, messages, onDelta, onEmotion });
      log("请求完成", id, "·", out.text.length, "字 ·", Date.now() - t0, "ms · 尝试", out.attempts,
          "· usage", out.usage ? JSON.stringify(out.usage) : "无");
      return out;
    } finally {
      flight.busy = false;
      flight.cancelRequested = false;
    }
  }

  return { chat, abort, isBusy: () => flight.busy, config };
}
