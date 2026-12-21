"use strict";
// Project Fatfish 肥鱼计划 · 语音制作器（voice-maker）· 傻瓜版
// 一键：自动找 GPT-SoVITS / RVC / ffmpeg → 没开就自动开起来 → 按台词表把缺的 wav 补齐
// 四步：GPT-SoVITS 9880 /tts → loudnorm(-20/TP-3) → RVC 7866 /convert → loudnorm(-22/TP-2) → line_XX.wav

var fs = require("node:fs");
var path = require("node:path");
var os = require("node:os");
var http = require("node:http");
var https = require("node:https");
var cp = require("node:child_process");

var api = null;
var running = false;

var DEFAULTS = {
  ttsUrl: "http://127.0.0.1:9880",
  rvcUrl: "http://127.0.0.1:7866",
  ttsDir: "",         // 留空 = 自动找
  rvcDir: "",         // 留空 = 自动找
  ffmpeg: "",         // 留空 = 自动找
  rvcVoice: "guanguanV1.pth",
  rvcIndex: "guanguanV1.index",
  refAudio: "",       // 留空 = %APPDATA%\大肥鱼桌宠\voice\hn_long.wav
  promptText: "我最爱我家宝宝了。宝宝那么那么爱我，我太幸福了。我怎么会遇到一个这么这么好的宝。",
  promptLang: "zh",
  speed: 1.0,
};
var st = Object.assign({}, DEFAULTS);

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function exists(p) { try { return !!(p && fs.existsSync(p)); } catch (e) { return false; } }

// ---------- 自动找路径 ----------
function scanRoots(re) {
  var out = [];
  var roots = ["D:", "C:", "E:", "F:"];
  for (var i = 0; i < roots.length; i++) {
    try {
      var names = fs.readdirSync(roots[i] + "\\");
      for (var j = 0; j < names.length; j++) if (re.test(names[j])) out.push(roots[i] + "\\" + names[j]);
    } catch (e) {}
  }
  return out;
}
function findTtsDir() {
  if (st.ttsDir && exists(path.join(st.ttsDir, "runtime", "python.exe"))) return st.ttsDir;
  var cands = [
    "D:\\GPT-SoVITS\\GPT-SoVITS-v2pro-20250604-nvidia50",
    "C:\\GPT-SoVITS\\GPT-SoVITS-v2pro-20250604-nvidia50",
    "D:\\GPT-SoVITS\\GPT-SoVITS-v2Pro-20250604",
    "D:\\GPT-SoVITS", "C:\\GPT-SoVITS", "E:\\GPT-SoVITS",
  ];
  try { cands = cands.concat(scanRoots(/GPT.?SoVITS/i)); } catch (e) {}
  for (var i = 0; i < cands.length; i++) {
    if (exists(path.join(cands[i], "runtime", "python.exe")) && exists(path.join(cands[i], "api_v2.py"))) return cands[i];
  }
  return "";
}
function findRvcDir() {
  if (st.rvcDir && exists(path.join(st.rvcDir, "runtime", "python.exe"))) return st.rvcDir;
  var cands = ["D:\\RVC\\RVC1006Nvidia", "C:\\RVC\\RVC1006Nvidia", "E:\\RVC\\RVC1006Nvidia"];
  try { cands = cands.concat(scanRoots(/^RVC/i)); } catch (e) {}
  for (var i = 0; i < cands.length; i++) if (exists(path.join(cands[i], "runtime", "python.exe"))) return cands[i];
  return "";
}
function findFfmpeg() {
  if (st.ffmpeg && exists(st.ffmpeg)) return st.ffmpeg;
  var cands = ["D:\\114514\\tools\\ffmpeg\\bin\\ffmpeg.exe", "C:\\pf-android\\ffmpeg.exe", "C:\\ffmpeg\\bin\\ffmpeg.exe", "D:\\ffmpeg\\bin\\ffmpeg.exe"];
  for (var i = 0; i < cands.length; i++) if (exists(cands[i])) return cands[i];
  try { cp.execFileSync("ffmpeg", ["-version"], { timeout: 5000, windowsHide: true, stdio: "ignore" }); return "ffmpeg"; } catch (e) {}
  return "";
}
function findRvcServerPy() {
  var cands = [
    path.join(process.env.APPDATA || "", "大肥鱼桌宠", "scripts", "rvc-server.py"),
    "D:\\新建文件夹 (2)\\新建文件夹\\desk-pet\\electron\\rvc-server.py",
    "C:\\pf\\electron\\rvc-server.py",
  ];
  for (var i = 0; i < cands.length; i++) if (exists(cands[i])) return cands[i];
  return "";
}
function userDataDir() { return path.join(process.env.APPDATA || "", "大肥鱼桌宠"); }
function refAudioDefault() { return path.join(userDataDir(), "voice", "hn_long.wav").replace(/\\/g, "/"); }

// ---------- 小工具 ----------
function post(urlStr, data, contentType, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var u = new URL(urlStr);
    var lib = u.protocol === "https:" ? https : http;
    var buf = Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
    var req = lib.request({
      hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80),
      path: u.pathname + u.search, method: "POST",
      headers: { "Content-Type": contentType, "Content-Length": buf.length },
    }, function (res) {
      var chunks = [];
      res.on("data", function (c) { chunks.push(c); });
      res.on("end", function () { resolve({ status: res.statusCode, body: Buffer.concat(chunks) }); });
    });
    req.on("error", reject);
    req.setTimeout(timeoutMs || 180000, function () { req.destroy(new Error("timeout")); });
    req.end(buf);
  });
}
function ping(urlStr, timeoutMs) {
  return new Promise(function (resolve) {
    try {
      var u = new URL(urlStr);
      var lib = u.protocol === "https:" ? https : http;
      var req = lib.get({ hostname: u.hostname, port: u.port, path: u.pathname, timeout: timeoutMs || 3000 }, function (res) { res.resume(); resolve(res.statusCode || 0); });
      req.on("error", function () { resolve(0); });
      req.on("timeout", function () { req.destroy(); resolve(0); });
    } catch (e) { resolve(0); }
  });
}
function getText(urlStr, timeoutMs) {
  return new Promise(function (resolve) {
    try {
      var u = new URL(urlStr);
      var lib = u.protocol === "https:" ? https : http;
      var req = lib.get({ hostname: u.hostname, port: u.port, path: u.pathname, timeout: timeoutMs || 3000 }, function (res) {
        var b = ""; res.on("data", function (c) { b += c; }); res.on("end", function () { resolve(b); });
      });
      req.on("error", function () { resolve(""); });
      req.on("timeout", function () { req.destroy(); resolve(""); });
    } catch (e) { resolve(""); }
  });
}
function ffmpegRun(bin, args, timeoutMs) {
  return new Promise(function (resolve, reject) {
    cp.execFile(bin, args, { timeout: timeoutMs || 120000, windowsHide: true }, function (err, so, se) {
      if (err) reject(new Error(String(se || err.message).slice(0, 300))); else resolve(true);
    });
  });
}
function langOf(text) { return /[\u3040-\u30ff]/.test(text) ? "ja" : "zh"; }

// ---------- 服务：没有就自动开 ----------
var ttsProbe = false, rvcProbe = false;
async function ensureTts() {
  if ((await ping(st.ttsUrl + "/docs")) > 0) { ttsProbe = true; return true; }
  var dir = findTtsDir();
  if (!dir) { api.log("找不到 GPT-SoVITS 目录（config.ttsDir 也没写）"); return false; }
  var py = path.join(dir, "runtime", "python.exe");
  var yaml = path.join(dir, "GPT_SoVITS", "configs", "tts_infer.yaml");
  api.log("GPT-SoVITS 没开 → 自动启动：" + dir);
  api.say("我先把语音引擎打开，等一下下。");
  try {
    var child = cp.spawn(py, ["-I", "api_v2.py", "-a", "127.0.0.1", "-p", "9880", "-c", yaml], { cwd: dir, detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
  } catch (e) { api.error("启动 GPT-SoVITS 失败：" + String((e && e.message) || e)); return false; }
  for (var i = 0; i < 60; i++) {
    await sleep(2000);
    if ((await ping(st.ttsUrl + "/docs")) > 0) { ttsProbe = true; api.log("GPT-SoVITS 就绪（等了 " + ((i + 1) * 2) + "s）"); return true; }
  }
  api.error("GPT-SoVITS 等了 120s 还没起来");
  return false;
}
async function ensureRvc() {
  if (!rvcProbe && (await ping(st.rvcUrl + "/health")) > 0) rvcProbe = true;
  if (rvcProbe) return true;
  var dir = findRvcDir();
  var py = dir ? path.join(dir, "runtime", "python.exe") : "";
  var srv = findRvcServerPy();
  if (!dir || !srv) { api.log("找不到 RVC（dir=" + dir + "，rvc-server.py=" + srv + "）"); return false; }
  api.log("RVC 没开 → 自动启动：" + dir);
  api.say("再开一个变声服务，马上好。");
  try {
    var child = cp.spawn(py, [srv, "7866", st.rvcVoice, st.rvcIndex], { cwd: dir, detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
  } catch (e) { api.error("启动 RVC 失败：" + String((e && e.message) || e)); return false; }
  for (var i = 0; i < 45; i++) {
    await sleep(2000);
    var t = await getText(st.rvcUrl + "/health");
    if (t && /"ok"\s*:\s*true/.test(t)) {
      rvcProbe = true;
      api.log("RVC 就绪（等了 " + ((i + 1) * 2) + "s）" + (/"sr"\s*:\s*40000/.test(t) ? "" : " · ⚠ sr 不是 40000：" + t.slice(0, 120)));
      return true;
    }
  }
  api.error("RVC 等了 90s 还没起来");
  return false;
}

// ---------- 一条四步 ----------
async function makeOne(text, outPath, ffbin) {
  var t1 = outPath + ".s1.wav", s2 = outPath + ".norm1.wav", t2 = outPath + ".s2.wav";
  try {
    var r1 = await post(st.ttsUrl + "/tts", {
      text: text, text_lang: langOf(text), ref_audio_path: st.refAudio,
      prompt_text: st.promptText, prompt_lang: st.promptLang,
      text_split_method: "cut5", speed_factor: Number(st.speed) || 1,
      media_type: "wav", streaming_mode: false,
    }, "application/json", 240000);
    if (r1.status !== 200 || r1.body.length < 5000) throw new Error("TTS " + r1.status + " (" + r1.body.length + "B)");
    fs.writeFileSync(t1, r1.body);
    await ffmpegRun(ffbin, ["-hide_banner", "-loglevel", "error", "-y", "-i", t1, "-af", "loudnorm=I=-20:TP=-3:LRA=8", "-ar", "40000", "-ac", "1", "-c:a", "pcm_s16le", s2]);
    var r2 = await post(st.rvcUrl + "/convert", fs.readFileSync(s2), "application/octet-stream", 300000);
    if (r2.status !== 200 || r2.body.length < 5000) throw new Error("RVC " + r2.status + " (" + r2.body.length + "B)");
    fs.writeFileSync(t2, r2.body);
    await ffmpegRun(ffbin, ["-hide_banner", "-loglevel", "error", "-y", "-i", t2, "-af", "loudnorm=I=-22:TP=-2:LRA=8", "-ar", "40000", "-ac", "1", "-c:a", "pcm_s16le", outPath]);
  } finally {
    [t1, s2, t2].forEach(function (x) { try { fs.unlinkSync(x); } catch (e) {} });
  }
}

// ---------- 一键补齐 ----------
async function generateMissing() {
  if (running) { try { api.notify({ title: "语音制作器", body: "还在做呢，等它跑完" }); } catch (e) {} return; }
  running = true;
  try {
    if (!st.refAudio) st.refAudio = refAudioDefault();
    var ffbin = findFfmpeg();
    if (!ffbin) { api.notify({ title: "语音制作器", body: "找不到 ffmpeg（config.ffmpeg 写一个全路径）" }); return; }
    if (!exists(st.refAudio)) { api.notify({ title: "语音制作器", body: "找不到参考音频：" + st.refAudio }); return; }

    var lines = [];
    try { lines = (await api.voice.lines()) || []; } catch (e) { lines = []; }
    var dir = "";
    try { dir = await api.voice.dir(); } catch (e) {}
    if (!lines.length || !dir) { api.notify({ title: "语音制作器", body: "拿不到台词表或目录（桌宠还没加载完？）" }); return; }

    var missing = [];
    for (var i = 0; i < lines.length; i++) {
      var fn = "line_" + String(i + 1).padStart(2, "0") + ".wav";
      if (!exists(path.join(dir, fn))) missing.push({ i: i, fn: fn, text: lines[i] });
    }
    if (!missing.length) { api.notify({ title: "语音制作器", body: "台词 " + lines.length + " 条，全都有语音了，不用做" }); return; }
    api.log("缺 " + missing.length + " 条（共 " + lines.length + "）→ 开做");

    // 自动把服务打开
    if (!(await ensureTts())) { api.notify({ title: "语音制作器", body: "GPT-SoVITS 没起来，做不了" }); return; }
    if (!(await ensureRvc())) { api.notify({ title: "语音制作器", body: "RVC 没起来，做不了" }); return; }

    var made = 0, failed = 0;
    try { api.say("开始补语音，一共 " + missing.length + " 条。"); } catch (e) {}
    for (var k = 0; k < missing.length; k++) {
      var it = missing[k];
      try {
        await makeOne(it.text, path.join(dir, it.fn), ffbin);
        made++;
        api.log("✓ " + it.fn + "（" + (k + 1) + "/" + missing.length + "）");
      } catch (e) { failed++; api.error("✗ " + it.fn + "：" + String((e && e.message) || e)); }
    }
    if (made > 0) { try { await api.voice.reload(); } catch (e) {} }
    try { api.notify({ title: "语音制作器", body: "完成：新做 " + made + " 条 · 失败 " + failed }); } catch (e) {}
    try { await api.say("语音补完了，" + made + " 条。"); } catch (e) {}
  } finally { running = false; }
}

async function checkStatus() {
  var lines = [];
  try { lines = (await api.voice.lines()) || []; } catch (e) {}
  var dir = "";
  try { dir = await api.voice.dir(); } catch (e) {}
  var ttsOk = (await ping(st.ttsUrl + "/docs")) > 0;
  var rvcOk = (await ping(st.rvcUrl + "/health")) > 0;
  var have = 0;
  try { have = lines.filter(function (t, i) { return exists(path.join(dir, "line_" + String(i + 1).padStart(2, "0") + ".wav")); }).length; } catch (e) {}
  api.log("状态：台词 " + lines.length + " · 已有 " + have + " · TTS " + (ttsOk ? "开" : "关") + " · RVC " + (rvcOk ? "开" : "关") +
    " · ttsDir=" + (findTtsDir() || "?") + " · rvcDir=" + (findRvcDir() || "?") + " · ffmpeg=" + (findFfmpeg() || "?") + " · ref=" + (st.refAudio || refAudioDefault()));
  try { api.notify({ title: "语音制作器", body: "台词 " + lines.length + " · 已有 " + have + " · TTS " + (ttsOk ? "开" : "关") + " · RVC " + (rvcOk ? "开" : "关") }); } catch (e) {}
}

module.exports = {
  async start(pluginApi) {
    api = pluginApi;
    try {
      var cfg = await api.config.get();
      st = Object.assign({}, DEFAULTS, cfg && typeof cfg === "object" ? cfg : {});
    } catch (e) {}
    if (!st.refAudio) st.refAudio = refAudioDefault();
    try {
      await api.menu.register([
        { id: "gen-missing", label: "一键补齐缺失语音（自动开服务）" },
        { id: "status", label: "语音制作器 · 状态" },
      ]);
    } catch (e) { api.log("注册菜单失败：" + String((e && e.message) || e)); }
    try {
      api.onEvent("menu", async function (kind, payload) {
        var id = String((payload && payload.id) || "");
        if (id === "gen-missing") return generateMissing();
        if (id === "status") return checkStatus();
      });
    } catch (e) { api.log("订阅菜单事件失败：" + String((e && e.message) || e)); }
    // 聊天语音也走 RVC：开机确认 RVC 在跑（没开就静默拉起，最多等 90s）
    setTimeout(function () {
      try {
        ensureRvc().then(function (ok) { api.log("RVC 检查：" + (ok ? "在跑" : "没起来")); }, function () {});
      } catch (e) {}
    }, 2000);
    api.log("语音制作器就绪（傻瓜版）· ttsDir=" + (findTtsDir() || "?") + " · rvcDir=" + (findRvcDir() || "?") + " · ffmpeg=" + (findFfmpeg() || "?"));
  },
  async stop() {},
};
