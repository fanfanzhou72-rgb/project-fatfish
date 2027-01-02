"use strict";
// Project Fatfish · QQ 接入（OneBot v11 / NapCat）
//
// 链路：
//   QQ → NapCat（OneBot v11）→ HTTP 上报到本插件（默认 127.0.0.1:8081）
//      → api.chat(text) 交给桌宠自带的 DSH 大脑
//      → onEvent("chat", {text}) 拿回复 → OneBot send_*_msg 发回 QQ
//
// 配置（%APPDATA%\大肥鱼桌宠\plugin-config.json 的 qq-bridge 段，见 config-example.json）：
//   enabled        开关（默认 false）
//   port           事件上报端口（只绑 127.0.0.1，默认 8081）
//   onebotUrl      NapCat 的 OneBot HTTP API（默认 http://127.0.0.1:3000）
//   napcatWebui    NapCat WebUI（扫码登录页，默认 http://127.0.0.1:6099/webui）
//   allowUsers     私聊白名单，逗号分隔 QQ 号（留空 = 不回任何私聊）
//   allowGroups    群白名单，逗号分隔群号（留空 = 不回任何群）
//   groupRequireAt 群里要 @ 机器人才回（默认 true）

const http = require("node:http");
const { execFile } = require("node:child_process");

const DEFAULTS = {
  enabled: false,
  port: 8081,
  onebotUrl: "http://127.0.0.1:3000",
  napcatWebui: "http://127.0.0.1:6099/webui",
  napcatBoot: "",                 // 可选：NapCat 独立版启动器或启动脚本绝对路径（留空时由面板引导选择）
  allowUsers: "",
  allowGroups: "",
  groupRequireAt: true,
};

const QUEUE_MAX = 5;        // 排队上限，超了丢最旧
const NOTICE_MS = Number(process.env.QQ_BRIDGE_NOTICE_MS) || 30000;
const ASK_TIMEOUT_MS = Number(process.env.QQ_BRIDGE_ASK_TIMEOUT_MS) || 16 * 60 * 1000; // DSH 单次最长 15 分钟，预留启动和传输时间
const SEG_DELAY_MS = 600;      // 分段发之间的间隔
const SEG_MAX = 6;             // 一条回复最多拆几段
const RATE_WINDOW_MS = 60000;   // 限流窗口
const RATE_MAX = 8;            // 同一个私聊/群 60 秒内最多处理几条（防刷屏）
const REPLY_MAX_CHARS = 1500;  // 一条回复最多发多少字（超了截断）
const RECENT_MAX = 5;          // 面板里「最近收到的消息」留几条

let api = null;
let cfg = Object.assign({}, DEFAULTS);
let server = null;
let timer = null;
let selfQQ = "";
let selfNick = "";
let onebotOk = false;
let lastErr = "";
let lastRecv = 0;
let lastSent = 0;
let notLoggedWarnAt = 0;
let recvCount = 0;
let sentCount = 0;
let lastText = "";
let lastTest = null;   // 最近一次「发测试消息」的结果 {ok, who, t}
const STATUS_PATH = process.env.PET_PLUGIN_DATA_DIR
  ? require("node:path").join(process.env.PET_PLUGIN_DATA_DIR,"qq-bridge-status.json")
  : (process.env.APPDATA || (require("node:os").homedir() + "\\AppData\\Roaming")) + "\\大肥鱼桌宠\\qq-bridge-status.json";

// 把实时状态写成一个 JSON 文件（QQ 面板读它；读不到时面板退回读日志）
function writeStatus() {
  try {
    require("node:fs").writeFileSync(STATUS_PATH, JSON.stringify({
      ts: Date.now(),
      enabled: !!cfg.enabled,
      listening: !!server?.listening, connectStep, connectError, bootPending,
      port: Number(cfg.port) || 8081,
      onebotUrl: baseUrl(),
      onebotOk: !!onebotOk,
      lastErr: String(lastErr || ""),
      selfQQ: selfQQ, selfNick: selfNick,
      queue: queue.length, busy: !!busy, waiting: !!waiter,
      lastRecv: lastRecv, lastSent: lastSent, lastText: lastText,
      recvCount: recvCount, sentCount: sentCount,
      napcatOk: !!napcatOk,
      recent: recent,
      lastTest: lastTest,
    }), "utf8");
  } catch (e) {}
}

const rateMap = new Map();   // key → 最近处理时间数组（限流）
const rateWarnAt = new Map();
const recent = [];           // 最近收到的几条（面板显示）
const seenIds = new Map();   // message_id → 时间（去重：OneBot 重连/重复推送不重复回）
const queue = [];
let busy = false;
let generation = 0;
let waiter = null;   // 同时只等一个会话的最终结果

function log() { try { api && api.log("[qq] " + Array.prototype.join.call(arguments, " ")); } catch (e) {} }
function warn() { try { api && api.warn("[qq] " + Array.prototype.join.call(arguments, " ")); } catch (e) {} }

function listOf(v) {
  return String(v == null ? "" : v).split(/[\s,，;；]+/).map(function (s) { return s.trim(); }).filter(Boolean);
}
function managedLink() {
  if (!cfg.managed) return null;
  const file = require("node:path").join(process.env.PET_QQ_MANAGED_DIR,"connection.json");
  const link = JSON.parse(require("node:fs").readFileSync(file,"utf8"));
  if (baseUrl() !== "http://127.0.0.1:"+link.api || Number(cfg.port)!==link.report ||
      !/^[a-f0-9]{64}$/.test(link.access) || !/^[a-f0-9]{64}$/.test(link.sign))
    throw Error("本机接口配置失效，请重新点击一键接入");
  return link;
}
function headers() {
  const link=managedLink();
  return {"Content-Type":"application/json",...(link ? {Authorization:"Bearer "+link.access} : {})};
}
function signed(req,body) {
  if (!cfg.managed) return true;
  try {
    const crypto=require("node:crypto");
    const expected=Buffer.from("sha1="+crypto.createHmac("sha1",managedLink().sign).update(body).digest("hex"));
    const actual=Buffer.from(req.headers["x-signature"]||"");
    return actual.length===expected.length && crypto.timingSafeEqual(actual,expected);
  } catch {return false;}
}
function baseUrl() { return String(cfg.onebotUrl || "").replace(/\/+$/, ""); }

// ---- 探 NapCat：机器人自己的 QQ 号 + 昵称 ----
async function refreshLogin() {
  try {
    const r = await fetch(baseUrl() + "/get_login_info", {
      method: "POST", headers: headers(), redirect:"error", body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    const j = await r.json();
    if (j && j.status === "ok" && Number(j.data?.user_id)>0) {
      const was = onebotOk;
      onebotOk = true;
      selfQQ = String(j.data.user_id || "");
      selfNick = String(j.data.nickname || "");
      lastErr = "";
      if (connectStep==="login") connectStep="ready";
      if (!was) log("NapCat 已连上：" + selfQQ + " / " + selfNick);
      writeStatus();
      return true;
    }
    onebotOk = false; lastErr = "get_login_info 返回异常";
  } catch (e) {
    onebotOk = false;
    lastErr = String(e && e.message ? e.message : e);
  }
  return false;
}

// 插件重启、重读设置和重新登录时，按实际监听状态恢复面板的扫码步骤。
function restoreLoginStep() {
  if (bootPending || connectError || !cfg.enabled || !server?.listening) return;
  connectStep = onebotOk ? "ready" : (napcatOk ? "login" : "");
}

// 登录轮询：在线 30 秒，等待扫码 3 秒，服务未启动 10 秒。
function armLoginPoll() {
  if (!api) return;
  if (timer) { try { clearTimeout(timer); } catch (e) {} timer = null; }
  const d = onebotOk ? 30000 : (connectStep==="login" ? 3000 : 10000);
  timer = setTimeout(function () {
    void refreshLogin().then(async function () {
      napcatOk = await napcatAlive();
      restoreLoginStep();
      if (!onebotOk && !napcatOk) noteOffline();
      writeStatus();
      armLoginPoll();
    });
  }, d);
}

// 探一下 NapCat 的 WebUI 通不通（6099）—— 没起的时候打开网页只会看到「未发送任何数据」
async function napcatAlive() {
  try {
    const r = await fetch(cfg.napcatWebui || "http://127.0.0.1:6099/webui", { method: "GET", signal: AbortSignal.timeout(2500) });
    await r.body?.cancel(); return r.ok || r.status === 401 || r.status === 403;
  } catch (e) { return false; }
}
function napcatBootPath() {
  const fsx = require("node:fs"), p = require("node:path");
  const file=String(cfg.napcatBoot || "").trim();
  if (file && p.isAbsolute(file) && fsx.statSync(file,{throwIfNoEntry:false})?.isFile()) return file;
  return "";
}
let connectStep="", connectError="";
let napcatOk = false, bootPending = false;

function noteOffline() {
  const now = Date.now();
  if (now - notLoggedWarnAt < 5 * 60 * 1000) return;  // 5 分钟最多提示一次
  notLoggedWarnAt = now;
  warn("OneBot 连不上（" + baseUrl() + "）：" + (lastErr || "未登录？") + " —— 菜单里「QQ 扫码登录」");
}

// ---- 发回 QQ（分段 + 失败重试一次） ----
async function oneSend(kind, id, text, atQQ, epoch = generation, photo, progress = false) {
  const url = baseUrl() + (kind === "group" ? "/send_group_msg" : "/send_private_msg");
  const msg = [];
  if (kind === "group" && atQQ) msg.push({ type: "at", data: { qq: String(atQQ) } });
  msg.push({ type: "text", data: { text: String(text) } });
  if (typeof photo === "string" && photo.length < 900000 && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/.test(photo)) {
    msg.push({type:"image", data:{file:"base64://" + photo.slice(23)}});
  }
  const body = kind === "group"
    ? { group_id: Number(id), message: msg }
    : { user_id: Number(id), message: msg };
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (!cfg.enabled || epoch !== generation) return false;
    try {
      const r = await fetch(url, {
        method: "POST", headers: headers(), redirect:"error",
        body: JSON.stringify(body), signal: AbortSignal.timeout(progress ? 4000 : 15000),
      });
      const j = await r.json();
      if (j && j.status === "ok") return true;
      throw new Error("OneBot 返回 " + JSON.stringify(j).slice(0, 120));
    } catch (e) {
      if (progress || attempt === 2) { warn("发回 QQ 失败：" + String(e && e.message ? e.message : e)); return false; }
      await sleep(500);
    }
  }
  return false;
}

// 一句话太长：优先在句末标点处断开（300 字上限），断不到就硬切
function cutLong(s) {
  if (s.length <= 300) return [s];
  const out = [];
  let rest = s;
  while (rest.length > 300) {
    const head = rest.slice(0, 300);
    let cut = Math.max(head.lastIndexOf("。"), head.lastIndexOf("！"), head.lastIndexOf("？"), head.lastIndexOf("；"), head.lastIndexOf("…"));
    if (cut < 120) { const c2 = head.lastIndexOf("，"); if (c2 >= 120) cut = c2; }
    if (cut < 80) cut = 300; else cut += 1;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}
// 把 markdown 痕迹抹掉（QQ 是纯文本：**粗体** / `代码` / # 标题 / - 列表 / [a](url)）
function plainify(s) {
  return String(s || "")
    .replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, function (m, code) { return String(code || "").trim(); })
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*]\s+/gm, "· ")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1 $2");
}
function splitReply(t) {
  const lines = String(t || "").replace(/\r/g, "").split("\n").map(function (s) { return s.trim(); }).filter(Boolean);
  const out = [];
  for (const l of lines) for (const part of cutLong(l)) out.push(part);
  // 总字数上限（超了截断）
  const capped = [];
  let total = 0;
  for (const s of out) {
    if (total >= REPLY_MAX_CHARS) break;
    const room = REPLY_MAX_CHARS - total;
    capped.push(s.length > room ? s.slice(0, room) : s);
    total += Math.min(s.length, room);
  }
  return capped.slice(0, SEG_MAX);
}

async function sendQQ(kind, id, text, opts) {
  const epoch = generation;
  let delivered = 0;
  const segs = splitReply(plainify(text));
  for (let i = 0; i < segs.length; i++) {
    const atQQ = (kind === "group" && i === 0 && opts && opts.uid) ? opts.uid : "";
    const ok = await oneSend(kind, id, segs[i], atQQ, epoch, i === 0 && opts?.photo);
    if (!ok || epoch !== generation) break;
    lastSent = Date.now(); sentCount++; delivered++; writeStatus();
    if (i < segs.length - 1) await sleep(SEG_DELAY_MS + Math.floor(Math.random() * 400));
  }
  if (delivered) log("已发回 " + (kind === "group" ? "群 " : "私聊 ") + id + "（" + delivered + "/" + segs.length + " 段）");
  if (delivered < segs.length) warn("回复未全部发出，成功 " + delivered + "/" + segs.length + " 段");
  writeStatus();
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// ---- 等 DSH 的一句回复 ----
function askDeskPet(item, imgPaths) {
  const epoch = generation;
  const opt = imgPaths.length === 1 ? { image: imgPaths[0] } : imgPaths.length ? { images: imgPaths } : undefined;
  return new Promise(function (resolve) {
    const started = Date.now();
    let retry, notice, deadline, pendingNotice, attempt = 0, retryCount = 0;
    const current = waiter = { id: "", ready: false, early: [], receive, cancel: () => finish({}) };
    function active() { return current === waiter && epoch === generation && cfg.enabled; }
    function finish(result) {
      if (current !== waiter) return;
      waiter = null;
      clearTimeout(retry);
      clearTimeout(notice);
      clearTimeout(deadline);
      writeStatus();
      // 进度提醒和最后的图文串行发送，避免答案后又冒出“还在想”。
      Promise.resolve(pendingNotice).then(() => resolve(result), () => resolve(result));
    }
    function receive(kind, p) {
      if (!active() || retry) return;
      const id = String(p.id || "");
      if (!current.ready) {
        // 主进程有时会先报 BUSY，后返回 api.chat 的请求编号。
        if (current.early.length < 12) current.early.push({kind, p});
        return;
      }
      if (current.id ? id !== current.id : id && !id.startsWith("qq-")) return;
      if (kind === "chat-error") {
        if (p.code === "BUSY") {
          const delay = Math.min(8000, 1000 * 2 ** Math.min(retryCount++, 3));
          retry = setTimeout(() => { retry = null; submit(); }, delay);
          return;
        }
        warn("聊天未完成，错误码 " + String(p.code || "UNKNOWN").slice(0, 40));
        finish({ text: p.code === "NO_KEY" ? "还没配置聊天服务，暂时没法回答。" : "这次对话出了点问题，稍后再试试吧。" });
        return;
      }
      const text = String(p.text || "").trim();
      log("对话结束，等待 " + (Date.now() - started) + "ms，忙碌重试 " + retryCount + " 次");
      finish({ text, photo: p.aborted ? undefined : p.photo });
    }
    async function submit() {
      if (!active()) return;
      const seq = ++attempt;
      current.ready = false;
      current.id = "";
      current.early = [];
      try {
        const r = await api.chat(item.text || "", opt);
        if (!active() || seq !== attempt) return;
        if (r?.ok === false) throw Error("注入失败");
        current.id = String(r?.id || "");
        current.ready = true;
        for (const e of current.early.splice(0)) receive(e.kind, e.p);
      } catch {
        if (active() && seq === attempt) finish({text:"这次没连上桌宠，稍后再试试吧。"});
      }
    }
    notice = setTimeout(() => {
      if (!active()) return;
      log("仍在等待本条回复，发送一次进度提醒");
      pendingNotice = oneSend(item.kind, item.id, "我还在处理这条，等我一下～不用重发。", item.uid, epoch, undefined, true)
        .then(ok => { if (ok && epoch === generation) { sentCount++; lastSent = Date.now(); writeStatus(); } })
        .catch(() => {});
    }, NOTICE_MS);
    deadline = setTimeout(() => {
      if (!active()) return;
      warn("等待正式回复达到上限，结束本条等待");
      finish({text:"这条等了太久，暂时没拿到结果。请稍后再试。"});
    }, ASK_TIMEOUT_MS);
    writeStatus();
    void submit();
  });
}

// ---- 队列（不丢消息，串行处理） ----
function enqueue(item) {
  if (queue.length >= QUEUE_MAX) { queue.shift(); warn("队列满（" + QUEUE_MAX + "），丢掉最旧一条"); }
  queue.push(item);
  writeStatus();
  void pump();
}

async function pump() {
  if (busy) return;
  busy = true;
  try {
    while (queue.length) {
      const item = queue.shift();
      const epoch = generation;
      writeStatus();
      try {
        const paths = [];
        for (const u of (item.images || [])) { if (epoch !== generation) break; const p = await downloadImage(u); if (p) paths.push(p); }
        if (epoch !== generation || !cfg.enabled) continue;
        if ((item.images || []).length && !paths.length) warn("图片没拿到 → 这条按纯文字处理");
        const r = await askDeskPet(item, paths);
        if (epoch !== generation || !cfg.enabled) continue;
        const reply = (r && r.text) || "";
        if (reply) await sendQQ(item.kind, item.id, reply, { uid: item.uid, photo: r.photo });
      } catch (e) { warn("处理一条出错：" + String(e && e.message ? e.message : e)); }
    }
  } finally { busy = false; writeStatus(); }
}

// ---- OneBot 事件 ----
function parseMessage(ev) {
  let text = "";
  let atSelf = false;
  const images = [];
  const m = ev.message;
  if (typeof m === "string") {
    if (selfQQ && m.indexOf("[CQ:at,qq=" + selfQQ) >= 0) atSelf = true;
    const mi = m.match(/\[CQ:image,[^\]]*url=([^,\]]+)/) || m.match(/\[CQ:mface,[^\]]*url=([^,\]]+)/);
    if (mi) images.push(mi[1]);
    text = m.replace(/\[CQ:face,[^\]]*\]/g, "[表情]").replace(/\[CQ:[^\]]+\]/g, "").trim();
  } else if (Array.isArray(m)) {
    for (const seg of m) {
      if (!seg) continue;
      if (seg.type === "text") text += (seg.data && seg.data.text) || "";
      else if (seg.type === "at" && selfQQ && String(seg.data && seg.data.qq) === selfQQ) atSelf = true;
      else if (seg.type === "image") { const u = String((seg.data && (seg.data.url || seg.data.file)) || ""); if (u && images.length < 3) images.push(u); }
      else if (seg.type === "face") text += "[表情]";                      // QQ 小黄脸 → 文本占位
      else if (seg.type === "mface") {                                     // 表情包：有 url 当图片看，没有就用 summary
        const u = String((seg.data && seg.data.url) || "");
        if (u && images.length < 3) images.push(u); else text += String((seg.data && seg.data.summary) || "[表情包]");
      }
      else if (seg.type === "bface") text += "[大表情]";
    }
    text = text.trim();
  }
  return { text: text, atSelf: atSelf, images: images };
}
// 把 QQ 图片下载到临时目录（拿不到就把图片丢了，按纯文字处理）
async function downloadImage(url) {
  try {
    const u = String(url || "").trim();
    if (!/^https?:\/\//i.test(u)) return "";
    const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) { warn("图片下载失败 " + r.status); return ""; }
    const ct = String((r.headers && r.headers.get("content-type")) || "");
    let ext = ".jpg";
    if (/png/i.test(ct)) ext = ".png"; else if (/webp/i.test(ct)) ext = ".webp"; else if (/gif/i.test(ct)) ext = ".gif";
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length || buf.length > 8 * 1024 * 1024) { warn("图片为空或太大：" + buf.length); return ""; }
    const p = require("node:path"), fsm = require("node:fs"), osm = require("node:os");
    const dir = p.join(osm.tmpdir(), "qq-bridge-inbox");
    fsm.mkdirSync(dir, { recursive: true });
    const fp = p.join(dir, "qq-" + Date.now() + ext);
    fsm.writeFileSync(fp, buf);
    return fp;
  } catch (e) { warn("图片下载出错：" + String(e && e.message ? e.message : e)); return ""; }
}

async function onOneBot(ev, epoch) {
  if (!cfg.enabled || epoch !== generation) return;
  if (!ev || ev.post_type !== "message") return;
  const kind = ev.message_type === "group" ? "group" : (ev.message_type === "private" ? "private" : "");
  if (!kind) return;
  if (!selfQQ && ev.self_id) selfQQ = String(ev.self_id);   // 事件自带 self_id → 重启头几秒也能认 @ / 判自身
  const uid = String(ev.user_id || "");
  if (selfQQ && uid === selfQQ) return;            // 自己发的不回（防回环）
  // 同一个 message_id 只处理一次（OneBot 重连/重复上报常见）
  if (ev.message_id != null) {
    const key = String(ev.message_id);
    const nowT = Date.now();
    if (seenIds.has(key)) return;
    seenIds.set(key, nowT);
    if (seenIds.size > 300) { for (const kv of seenIds) { if (seenIds.size <= 200) break; if (nowT - kv[1] > 600000) seenIds.delete(kv[0]); } }
  }
  const gid = kind === "group" ? String(ev.group_id || "") : "";
  let pm = parseMessage(ev);

  if (kind === "private") {
    const allow = listOf(cfg.allowUsers);
    if (!allow.length) return;              // 没配白名单 → 不回
    if (allow.indexOf(uid) < 0) return;
  } else {
    const allowG = listOf(cfg.allowGroups);
    if (!allowG.length || allowG.indexOf(gid) < 0) return;
    if (cfg.groupRequireAt && !pm.atSelf && !selfQQ) { try { await refreshLogin(); } catch (e) {} pm = parseMessage(ev); }
    if (cfg.groupRequireAt && !pm.atSelf) return;
  }
  if (!cfg.enabled || epoch !== generation) return;
  if (!pm.text && !pm.images.length) return;
  const sender = (ev && ev.sender) || {};
  const nick = String(sender.card || sender.nickname || "").trim().slice(0, 24);   // 群名片优先，其次昵称

  // 限流：同一个私聊/群 60 秒内最多 RATE_MAX 条
  const rk = kind + ":" + (kind === "group" ? gid : uid);
  const nowMs = Date.now();
  const hits = (rateMap.get(rk) || []).filter(function (t) { return nowMs - t < RATE_WINDOW_MS; });
  if (hits.length >= RATE_MAX) {
    if (!(rateWarnAt.get(rk) && nowMs - rateWarnAt.get(rk) < RATE_WINDOW_MS)) { rateWarnAt.set(rk, nowMs); warn("限流：" + rk + " 60 秒内超过 " + RATE_MAX + " 条，先不回"); }
    return;
  }
  hits.push(nowMs); rateMap.set(rk, hits);
  lastRecv = Date.now();
  const shown = pm.text || (pm.images.length ? (pm.images.length > 1 ? ("[" + pm.images.length + " 张图片]") : "[图片]") : "");
  recvCount++; lastText = shown.slice(0, 80);
  recent.unshift({ t: nowMs, from: (kind === "group" ? ("群 " + gid) : ("私聊 " + uid)) + (nick ? " · " + nick : ""), text: shown.slice(0, 80) });
  if (recent.length > RECENT_MAX) recent.length = RECENT_MAX;
  log("收到 " + (kind === "group" ? "群 " + gid : "私聊 " + uid) + (nick ? "（" + nick + "）" : "") + "：" + (shown).slice(0, 40));
  writeStatus();
  // 群聊：把说话人昵称带进文本（DSH 才知道是谁在说）；私聊不必
  const textForAi = (kind === "group" && nick && pm.text) ? (nick + "：" + pm.text) : pm.text;
  enqueue({ kind: kind, id: kind === "group" ? gid : uid, text: textForAi, images: pm.images, uid: uid });
}

// ---- HTTP 上报口 ----
function stopServer() {
  generation++;
  queue.length = 0;
  if (waiter) waiter.cancel();
  if (server) { try { server.close(); } catch (e) {} server = null; }
  writeStatus();
}
function startServer() {
  stopServer();
  const port = Number(cfg.port) || 8081;
  if (!Number.isInteger(port) || port < 1 || port > 65535) { warn("无效的上报端口"); return; }
  const epoch = generation;
  server = http.createServer(function (req, res) {
    req.setEncoding("utf8");
    if (req.method !== "POST") { res.writeHead(200, { "Content-Type": "text/plain" }); res.end("qq-bridge"); return; }
    let b = "";
    req.on("data", function (c) { b += c; if (b.length > 2 * 1024 * 1024) req.destroy(); });
    req.on("end", function () {
      if (!signed(req,b)) { res.writeHead(403); res.end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      let ev = null;
      try { ev = JSON.parse(b); } catch (e) { return; }
      void onOneBot(ev, epoch).catch(function (e) { warn("处理事件出错：" + String(e && e.message ? e.message : e)); });
    });
  });
  server.on("error", function (e) { if (epoch !== generation) return; warn("监听 127.0.0.1:" + port + " 失败：" + String(e && e.message ? e.message : e)); server = null; writeStatus(); });
  server.listen(port, "127.0.0.1", function () {
    if (epoch !== generation) return;
    log("OneBot 上报口已监听 127.0.0.1:" + port);
    restoreLoginStep();
    writeStatus();
    armLoginPoll();
  });
  if (!listOf(cfg.allowUsers).length && !listOf(cfg.allowGroups).length) warn("白名单是空的：私聊/群都不会回。去 plugin-config.json 的 qq-bridge 段填 allowUsers / allowGroups");
}

async function reloadConfig() {
  connectStep="";connectError="";
  try { cfg = Object.assign({}, DEFAULTS, await api.config.get()); } catch (e) { warn("读配置失败：" + e.message); }
  if (cfg.enabled) startServer(); else stopServer();
  writeStatus();
}

function configPath() {
  const base = process.env.APPDATA || "";
  return base + "\\大肥鱼桌宠\\plugin-config.json";
}

// 打开 plugin-config.json（没有 qq-bridge 段就写一份默认的）
async function openConfigFile() {
  try {
    const p = configPath();
    let all = {};
    if (require("node:fs").existsSync(p)) all = JSON.parse(require("node:fs").readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
    if (!all || typeof all !== "object" || Array.isArray(all)) throw new Error("无效配置，已保留原文件");
    if (!all["qq-bridge"] || typeof all["qq-bridge"] !== "object") {
      all["qq-bridge"] = Object.assign({}, DEFAULTS);
      try { require("node:fs").mkdirSync(require("node:path").dirname(p), { recursive: true }); } catch (e) {}
      require("node:fs").writeFileSync(p, JSON.stringify(all, null, 2));
    } else {
      // 把缺的字段补上，方便用户看着改
      let changed = false;
      for (const k of Object.keys(DEFAULTS)) { if (!(k in all["qq-bridge"])) { all["qq-bridge"][k] = DEFAULTS[k]; changed = true; } }
      if (changed) require("node:fs").writeFileSync(p, JSON.stringify(all, null, 2));
    }
    execFile("notepad.exe", [p], function () {});
    log("打开配置文件：" + p);
  } catch (e) { warn("打开配置文件失败：" + String(e && e.message ? e.message : e)); }
}

function openUrl(url) {
  try {
    execFile("rundll32.exe", ["url.dll,FileProtocolHandler", String(url)], function (e) {
      if (e) warn("打开浏览器失败：" + String(e.message || e));
    });
  } catch (e) { warn("打开浏览器出错：" + String(e && e.message ? e.message : e)); }
}

async function handleMenu(id) {
  if (id === "status") {
    try {
      await refreshLogin();
      const allow = listOf(cfg.allowUsers).join(",") || "（空）";
      const allowG = listOf(cfg.allowGroups).join(",") || "（空）";
      const fmt = function (t) { return t ? new Date(t).toTimeString().slice(0, 8) : "—"; };
      const body = [
        "开关：" + (cfg.enabled ? "开" : "关"),
        "上报口：127.0.0.1:" + cfg.port + (server ? "（监听中）" : "（未监听）"),
        "OneBot：" + (onebotOk ? "已连 " + baseUrl() : "连不上 " + baseUrl() + (lastErr ? "（" + lastErr.slice(0, 40) + "）" : "")),
        "登录 QQ：" + (selfQQ ? selfQQ + " / " + selfNick : "未知"),
        "私聊白名单：" + allow + "  群白名单：" + allowG,
        "队列：" + queue.length + " 条排队" + (busy ? "（处理中）" : ""),
        "最近收：" + fmt(lastRecv) + "  最近发：" + fmt(lastSent),
      ].join("\n");
      await api.notify({ title: "QQ 接入 · 状态", body: body });
    } catch (e) { warn("status 出错 " + e.message); }
    return;
  }
  if (id === "toggle") {
    connectStep="";connectError="";
    const enabled = !cfg.enabled;
    cfg.enabled = enabled;
    if (!enabled) stopServer();
    try { await api.config.set({ enabled }); } catch (e) { warn("开关未能保存，请检查配置文件"); }
    if (cfg.enabled && !server) startServer();
    writeStatus();
    log("开关 → " + (cfg.enabled ? "开" : "关"));
    if (cfg.enabled && !listOf(cfg.allowUsers).length && !listOf(cfg.allowGroups).length) {
      try { await api.notify({ title: "QQ 接入", body: "已打开，但白名单还是空的：右键 插件 ▸ QQ 接入 ▸ 打开配置文件，填 allowUsers（你的 QQ 号）后点「重读配置」" }); } catch (e) {}
    }
    return;
  }
  if (id === "login") {
    napcatOk = await napcatAlive(); writeStatus();
    if (!napcatOk) {
      const bat = napcatBootPath();
      const body = "NapCat 没在运行（WebUI 连不上：\n" + (cfg.napcatWebui || "http://127.0.0.1:6099/webui") + "）\n先启动它：菜单「QQ 接入 · 启动 NapCat」" + (bat ? "（" + bat + "）" : "（没找到启动脚本，手动跑 NapCat）");
      warn("[qq] " + body.replace(/\n/g, " "));
      try { await api.notify({ title: "QQ 接入 · NapCat 没在跑", body: body }); } catch (e) {}
      return;
    }
    openUrl(cfg.napcatWebui || "http://127.0.0.1:6099/webui");
    log("打开 NapCat 扫码登录页：" + cfg.napcatWebui);
    return;
  }
  if (id === "startnapcat" || id === "connect" || id === "auto") {
    if (bootPending) return;
    bootPending = true;
    const connect=id==="connect" || id==="auto";
    const epoch=generation;
    let created=null;
    connectStep="checking";connectError="";writeStatus();
    try {
      const next=Object.assign({}, DEFAULTS, await api.config.get());
      if(epoch!==generation) return;
      const auto=connect && api.prepareQQ && (id==="auto" || next.managed || (!next.napcatBoot &&
        next.onebotUrl===DEFAULTS.onebotUrl && next.napcatWebui===DEFAULTS.napcatWebui &&
        Number(next.port)===DEFAULTS.port));
      if(auto){
        connectStep="installing";writeStatus();
        const prepared=await api.prepareQQ();
        if(epoch!==generation)return;
        await api.config.set(prepared);
        if(epoch!==generation)return;
        Object.assign(next,prepared);
        connectStep="starting";writeStatus();
      }
      const rebind=Number(cfg.port)!==Number(next.port) || !!cfg.managed!==!!next.managed;
      cfg=next;
      const logged=connect && await refreshLogin();
      napcatOk=logged ? napcatOk : await napcatAlive();
      const wasRunning=napcatOk;
      if (!logged && !napcatOk) {
        if(epoch!==generation) return;
        connectStep="starting";writeStatus();
        if(!auto){
          const file = napcatBootPath(), path = require("node:path");
          if (!file) { connectStep="missing"; throw new Error("未找到 NapCat，请选择独立版 NapCatWinBootMain.exe。"); }
          if (!path.isAbsolute(file) || !require("node:fs").statSync(file, { throwIfNoEntry: false })?.isFile())
            throw new Error("请检查 qq-bridge.napcatBoot，找不到启动文件：" + file);
          const exe = /^NapCatWinBootMain\.exe$/i.test(path.basename(file));
          if (!exe && !/\.(bat|cmd)$/i.test(file)) throw new Error("请选择 NapCatWinBootMain.exe 或 bat/cmd 启动脚本");
          const cwd = path.dirname(file);
          const child = require("node:child_process").spawn(exe ? file : "cmd.exe",
            exe ? [] : ["/d", "/v:off", "/c", '"%FATFISH_NAPCAT_SCRIPT%"'],
            { cwd, detached: true, stdio: "ignore", windowsHide: true,
              ...(exe ? {} : { windowsVerbatimArguments: true, env: { ...process.env, FATFISH_NAPCAT_SCRIPT: file } }) });
          await new Promise((resolve, reject) => {
            child.once("error", reject);
            child.once("spawn", resolve);
          });
          child.unref();
          log("启动 NapCat：" + file);
        }
        const deadline=Date.now()+45000;
        while(Date.now()<deadline && epoch===generation) {
          await sleep(1000);
          if(await napcatAlive()){napcatOk=true;break;}
          if(connect && await refreshLogin())break;
        }
        if(epoch!==generation) return;
        if(!napcatOk && !(connect && onebotOk))throw new Error("45 秒内没有检测到服务，请重新选择启动器或检查 WebUI 端口。");
      }
      if(epoch!==generation) return;
      if(!connect){
        connectStep="";
        await api.notify({title:"QQ 接入",body:wasRunning?"NapCat 已运行":"NapCat 已就绪"});
        return;
      }
      if(rebind || !server?.listening){
        startServer();
        const pending=created=server;
        if(!pending) throw new Error("上报端口无效");
        await new Promise((resolve,reject)=>{
          pending.once("listening",resolve);
          pending.once("close",()=>reject(new Error("接入已取消")));
          pending.once("error",e=>reject(new Error("上报端口 "+cfg.port+" 无法监听（"+e.code+"），请检查端口占用。")));
        });
        if(server!==pending)return;
      }
      const active=generation;
      await api.config.set({enabled:true});
      if(active!==generation)return;
      cfg.enabled=true;
      const online=logged || await refreshLogin();
      if(active!==generation)return;
      if (!online) {
        const u=new URL(cfg.napcatWebui);
        if(!["http:","https:"].includes(u.protocol)) throw new Error("请检查 WebUI 地址");
        if (!cfg.managed && (!cfg.napcatBoot || !/NapCatWinBootMain\.exe$/i.test(cfg.napcatBoot))) openUrl(u.href);
      }
      connectStep=online?"ready":"login";
      armLoginPoll();
    } catch (e) {
      if(connectStep!=="missing")connectStep="error";
      connectError=String(e.message||e);
      if(created && server===created)stopServer();
      if(connect && !server?.listening)cfg.enabled=false;
      warn(connectError);
      try { await api.notify({title:"QQ 接入",body:connectError}); } catch {}
    } finally {bootPending=false;writeStatus();}
    return;
  }
  if (id === "openconfig") { await openConfigFile(); return; }
  if (id === "reload") {
    await reloadConfig();
    try { await api.notify({ title: "QQ 接入", body: "配置已重新读取（enabled=" + cfg.enabled + "，端口 " + cfg.port + "）" }); } catch (e) {}
    return;
  }
  if (id === "test") {
    const who = listOf(cfg.allowUsers)[0];
    if (!cfg.enabled) { await api.notify({title:"QQ 接入",body:"接入已关闭，未发送测试消息"}); return; }
    if (!who) { try { await api.notify({ title: "QQ 接入", body: "私聊白名单是空的，没地方发测试消息" }); } catch (e) {} return; }
    const ok = await oneSend("private", who, "【QQ 接入】测试消息：这条能收到，说明发送链路通。");
    if (ok) lastSent = Date.now();
    lastTest = { ok: !!ok, who: who, t: Date.now() };
    writeStatus();
    try { await api.notify({ title: "QQ 接入", body: ok ? "测试消息已发到 " + who : "测试消息发送失败（看日志）" }); } catch (e) {}
    return;
  }
}

module.exports = {
  async start(a) {
    api = a;
    connectStep = ""; connectError = "";
    try { cfg = Object.assign({}, DEFAULTS, await api.config.get()); } catch (e) { warn("读配置失败：" + (e && e.message)); }
    api.onEvent(["chat", "chat-error", "menu"], function (kind, payload) {
      if (kind === "chat" || kind === "chat-error") { waiter?.receive(kind, payload || {}); return; }
      if (kind === "menu" && payload && payload.id) void handleMenu(String(payload.id));
    });
    try {
      await api.menu.register([
        { id: "status", label: "QQ 接入 · 查看状态" },
        { id: "toggle", label: "QQ 接入 · 开关" },
        { id: "connect", label: "一键接入 QQ" },
        { id: "auto", label: "QQ 接入 · 改用自动配置" },
        { id: "login", label: "QQ 扫码登录（打开 NapCat 网页）" },
        { id: "startnapcat", label: "QQ 接入 · 启动 NapCat" },
        { id: "test", label: "QQ 接入 · 发测试消息" },
        { id: "openconfig", label: "QQ 接入 · 打开配置文件（填白名单）" },
        { id: "reload", label: "QQ 接入 · 重读配置" },
      ]);
    } catch (e) { warn("注册菜单失败：" + (e && e.message)); }
    await refreshLogin();
    napcatOk = await napcatAlive();
    if (!onebotOk && !napcatOk) noteOffline();
    if (cfg.enabled) startServer();
    if (cfg.enabled && cfg.managed && !napcatOk && !onebotOk && api.prepareQQ) void handleMenu("connect");
    armLoginPoll();
    log("就绪（enabled=" + cfg.enabled + "，port=" + cfg.port + "，登录=" + (selfQQ || "?") + "）");
    writeStatus();
  },

  async stop() {
    stopServer();
    if (timer) { clearInterval(timer); timer = null; }
    busy = false;
    queue.length = 0;
    api = null;
  },
};
