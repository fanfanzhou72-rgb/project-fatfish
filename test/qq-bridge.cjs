"use strict";
// qq-bridge 插件的自测（不连真 NapCat / 不连真 DSH，用 mock）
// 用法： node test/qq-bridge.cjs
const path = require("node:path");
const http = require("node:http");

const fs = require("node:fs");
const temp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "qq-bridge (测试) "));
process.env.APPDATA = temp;
fs.mkdirSync(path.join(temp, "大肥鱼桌宠"));
process.on("exit", () => fs.rmSync(temp, {recursive:true, force:true}));
const boot = path.join(temp, "NapCatWinBootMain.exe");
fs.writeFileSync(boot, "");
let online = false, starts = 0, logged=true, opened=0;
require("node:child_process").execFile=(file,args,cb)=>{opened++; cb(null);};
const notices = [];
require("node:child_process").spawn = (file, args, opts) => {
  starts++;
  ok(file === boot && args.length === 0 && opts.cwd === temp, "独立版路径和工作目录正确");
  const child = new (require("node:events").EventEmitter)();
  child.unref = () => {};
  process.nextTick(() => { online = true; child.emit("spawn"); });
  return child;
};
const sent = [];
const chatCalls = [];
let eventCb = null;
let replyDelay = 50;
let replyMaker = function (text) { return "回复:" + text; };

function jres(res, obj) { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); }

const mockOneBot = http.createServer(function (req, res) {
  let b = "";
  req.on("data", function (c) { b += c; });
  req.on("end", function () {
    if (req.url === "/webui") { res.writeHead(online ? 200 : 404); return res.end(); }
    if (req.url === "/get_login_info") return jres(res, logged ? { status: "ok", data: { user_id: 333, nickname: "测试机器人" } } : {status:"failed"});
    if (req.url === "/send_private_msg" || req.url === "/send_group_msg") {
      sent.push({ url: req.url, body: JSON.parse(b) });
      return jres(res, { status: "ok", retcode: 0 });
    }
    jres(res, { status: "ok" });
  });
});

const cfg = { napcatBoot: boot, enabled: true, port: 18081, onebotUrl: "http://127.0.0.1:3999", napcatWebui: "http://127.0.0.1:3999/webui", allowUsers: "111", allowGroups: "222", groupRequireAt: true };
const api = {
  log: function () { console.log("  [plugin]", Array.prototype.join.call(arguments, " ")); },
  warn: function () { console.log("  [warn]", Array.prototype.join.call(arguments, " ")); },
  onEvent: function (kinds, cb) { eventCb = cb; },
  menu: { register: async function (items) { console.log("  menu:", items.map(function (i) { return i.id; }).join(",")); } },
  config: { get: async function () { return cfg; }, set: async function (p) { Object.assign(cfg, p); return cfg; } },
  chat: async function (text) {
    chatCalls.push(text);
    setTimeout(function () { if (eventCb) eventCb("chat", { text: replyMaker(text) }); }, replyDelay);
  },
  notify: async function (o) { notices.push(o.body); console.log("  notify:", (o && o.body) || o); },
  say: async function (t) { console.log("  say:", t); },
};

function post(port, obj) {
  return new Promise(function (resolve, reject) {
    const b = JSON.stringify(obj);
    const r = http.request({ host: "127.0.0.1", port: port, path: "/", method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(b) } }, function (res) { res.resume(); res.on("end", resolve); });
    r.on("error", reject); r.end(b);
  });
}
const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
async function waitUntil(fn, ms) { const t0 = Date.now(); while (Date.now() - t0 < (ms || 5000)) { if (fn()) return true; await sleep(100); } return fn(); }
let fails = 0;
function ok(cond, msg) { console.log((cond ? "  PASS " : "  FAIL ") + msg); if (!cond) fails++; }

(async function () {
  await new Promise(function (r) { mockOneBot.listen(3999, "127.0.0.1", r); });
  const plugin = require(path.join(__dirname, "..", "plugins", "qq-bridge", "index.js"));
  await plugin.start(api);
  await sleep(200);

  // 1) 白名单私聊 → 应触发 chat 并回 QQ
  await post(18081, { post_type: "message", message_type: "private", user_id: 111, raw_message: "你好", message: [{ type: "text", data: { text: "你好" } }] });
  await sleep(400);
  ok(chatCalls.length === 1 && chatCalls[0] === "你好", "白名单私聊 注入 api.chat");
  ok(sent.length === 1 && sent[0].url === "/send_private_msg" && sent[0].body.user_id === 111 && sent[0].body.message[0].data.text === "回复:你好", "私聊回复发回 QQ");

  // 2) 非白名单私聊 → 不应触发
  await post(18081, { post_type: "message", message_type: "private", user_id: 999, raw_message: "你好", message: [{ type: "text", data: { text: "你好" } }] });
  await sleep(300);
  ok(chatCalls.length === 1, "非白名单私聊 被忽略");

  // 2b) 自己（机器人）发的不回（防回环）
  await post(18081, { post_type: "message", message_type: "private", user_id: 333, raw_message: "x", message: [{ type: "text", data: { text: "x" } }] });
  await sleep(200);
  ok(chatCalls.length === 1, "机器人自己的消息不回");

  // 3) 群聊不 @ → 不回
  await post(18081, { post_type: "message", message_type: "group", group_id: 222, user_id: 111, raw_message: "hi", message: [{ type: "text", data: { text: "hi" } }] });
  await sleep(300);
  ok(chatCalls.length === 1, "群聊没 @ 不回");

  // 4) 群聊 @ 机器人 → 回群
  await post(18081, { post_type: "message", message_type: "group", group_id: 222, user_id: 111, raw_message: "[CQ:at,qq=333] hi", message: [{ type: "at", data: { qq: "333" } }, { type: "text", data: { text: " hi" } }] });
  await sleep(400);
  ok(chatCalls.length === 2 && chatCalls[1] === "hi", "群聊 @ 注入 api.chat");
  ok(sent.length === 2 && sent[1].url === "/send_group_msg" && sent[1].body.group_id === 222 && sent[1].body.message[0].type === "at" && sent[1].body.message[0].data.qq === "111" && sent[1].body.message[1].type === "text" && sent[1].body.message[1].data.text === "回复:hi", "群聊回复发回群");

  // 5) 分段：回复有换行 → 拆成多条发
  replyMaker = function (t) { return "第一段\n第二段\n第三段"; };
  await post(18081, { post_type: "message", message_type: "private", user_id: 111, raw_message: "分段", message: [{ type: "text", data: { text: "分段" } }] });
  await waitUntil(function () { return sent.length >= 5; }, 5000);
  await sleep(300);
  const segs = sent.slice(2, 5).map(function (s) { return s.body.message[0].data.text; });
  ok(segs.length === 3 && segs[0] === "第一段" && segs[2] === "第三段", "回复按行分段发送：" + segs.join(" / "));
  replyMaker = function (text) { return "回复:" + text; };

  // 6) 队列：连发两条，回复慢一点（300ms）→ 两条都要回
  replyDelay = 300;
  await sleep(500); const s0 = sent.length;
  await post(18081, { post_type: "message", message_type: "private", user_id: 111, raw_message: "排队1", message: [{ type: "text", data: { text: "排队1" } }] });
  await post(18081, { post_type: "message", message_type: "private", user_id: 111, raw_message: "排队2", message: [{ type: "text", data: { text: "排队2" } }] });
  await waitUntil(function () { return sent.length >= s0 + 2; }, 6000);
  ok(sent.length - s0 === 2, "连发两条都回了（队列不丢） sent=" + (sent.length - s0));
  replyDelay = 50;

  // 7) 菜单
  await eventCb("menu", { id: "toggle" });
  await sleep(100);
  ok(cfg.enabled === false, "菜单 toggle 改了 enabled");
  await eventCb("menu", { id: "toggle" });
  await sleep(100);
  ok(cfg.enabled === true, "再 toggle 回来");
  await eventCb("menu", { id: "status" });
  await sleep(200);
  await eventCb("menu", { id: "test" });
  await sleep(200);
  eventCb("menu", { id: "startnapcat" });
  eventCb("menu", { id: "startnapcat" });
  await waitUntil(() => notices.some(s => s.includes("NapCat 已就绪")));
  ok(starts === 1 && notices.some(s => s.includes("NapCat 已就绪")), "404 时启动，连点只启动一次并等待就绪");
  eventCb("menu", { id: "startnapcat" });
  await waitUntil(() => notices.some(s => s.includes("NapCat 已运行")));
  ok(starts === 1 && notices.some(s => s.includes("NapCat 已运行")), "已在线不再启动");

  const status=()=>JSON.parse(fs.readFileSync(path.join(temp,"大肥鱼桌宠","qq-bridge-status.json"),"utf8"));
  const before=sent.length;
  eventCb("menu",{id:"toggle"});
  await waitUntil(()=>!cfg.enabled);
  logged=false;online=false;cfg.napcatBoot="";
  eventCb("menu",{id:"connect"});
  await waitUntil(()=>status().connectStep==="missing"&&!status().bootPending);
  ok(!cfg.enabled && starts===1,"无启动器时引导选择，不误开接收");
  cfg.napcatBoot=boot;
  eventCb("menu",{id:"connect"});eventCb("menu",{id:"connect"});
  await waitUntil(()=>status().connectStep==="login"&&!status().bootPending);
  ok(starts===2 && opened===0 && cfg.enabled && status().listening,"一次启动并进入面板扫码，自动开启接收");
  await plugin.stop();
  await plugin.start(api);
  ok(await waitUntil(()=>status().listening && status().connectStep==="login"),"扫码前重启插件，恢复扫码状态");
  eventCb("menu",{id:"reload"});
  await sleep(150);
  ok(status().listening && status().connectStep==="login" && starts===2,"重读设置保留扫码状态，不重复启动");
  logged=true;
  eventCb("menu",{id:"connect"});
  await waitUntil(()=>status().connectStep==="ready"&&!status().bootPending);
  ok(status().onebotOk && starts===2 && opened===0 && sent.length===before,"已登录复用，不重复打开或发消息");
  eventCb("menu",{id:"toggle"});
  await waitUntil(()=>!cfg.enabled);
  cfg.port=3999;
  eventCb("menu",{id:"connect"});
  await waitUntil(()=>status().connectStep==="error"&&!status().bootPending);
  ok(!cfg.enabled && !status().listening && status().connectError.includes("3999"),"端口冲突时给出明确提示且不误报在线");
  await plugin.stop();
  mockOneBot.close();
  console.log(fails === 0 ? "ALL PASS" : ("FAILS: " + fails));
  process.exit(fails === 0 ? 0 : 1);
})().catch(function (e) { console.error("TEST ERROR", e); process.exit(1); });
