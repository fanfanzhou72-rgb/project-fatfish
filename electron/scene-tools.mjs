// scene-tools.mjs —— 场景聊天扩展：表情包 / 画图 / 看图 / 搜图
// 参照 QQ 大肥鱼那套的原理，这里是直接由主进程做（桌宠聊天没有工具调用）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = (() => { try { return os.homedir(); } catch (e) { return process.env.USERPROFILE || ""; } })();
const QWEN_BASE = "https://maas.qianwenaiapi.com/compatible-mode/v1";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";

export function qwenKey() {
  for (const p of [path.join(HOME, ".dsh", "qwencloud.key"), path.join(process.env.USERPROFILE || "", ".dsh", "qwencloud.key")]) {
    try { const k = fs.readFileSync(p, "utf8").trim(); if (k) return k; } catch (e) {}
  }
  return process.env.QWEN_KEY || "";
}

/* ================= 图片尺寸 / 类型 ================= */
export function imgSize(buf) {
  try {
    if (!buf || buf.length < 30) return null;
    // PNG
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), type: "png" };
    // GIF
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8), type: "gif" };
    // JPEG
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const m = buf[i + 1];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5), type: "jpeg" };
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) break;
        i += 2 + len;
      }
      return { w: 0, h: 0, type: "jpeg" };
    }
    // WEBP
    if (buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP") {
      const c = buf.slice(12, 16).toString();
      if (c === "VP8X") return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3), type: "webp" };
      if (c === "VP8 ") return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff, type: "webp" };
      if (c === "VP8L") { const b = buf.readUInt32LE(21); return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1, type: "webp" }; }
    }
  } catch (e) {}
  return null;
}
export function guessMime(buf) {
  const s = imgSize(buf);
  if (!s) return "";
  if (s && s.type === "png") return "image/png";
  if (s && s.type === "gif") return "image/gif";
  if (s && s.type === "webp") return "image/webp";
  return "image/jpeg";
}

/* ================= 表情包 ================= */
export function listStickers(dir) {
  try { return fs.readdirSync(dir).filter((f) => /\.(png|jpg|jpeg|gif|webp)$/i.test(f)).slice(0, 120); } catch (e) { return []; }
}
export function resolveSticker(dir, raw) {
  const list = listStickers(dir);
  const r = String(raw || "").trim();
  if (!r) return "";
  return list.find((s) => s === r) || list.find((s) => s.replace(/\.[^.]+$/, "") === r) || list.find((s) => s.includes(r)) || "";
}
export function parseSticker(text, dir) {
  let hit = "";
  const clean = String(text || "").replace(/\[STICKER[:：]\s*([^\]]+)\]/gi, (_, name) => {
    if (!hit) { const r = resolveSticker(dir, name); if (r) hit = path.join(dir, r); }
    return "";
  }).replace(/\n{3,}/g, "\n\n").trim();
  return { text: clean, stickerPath: hit };
}
export function randomSticker(dir) {
  const l = listStickers(dir);
  return l.length ? path.join(dir, l[Math.floor(Math.random() * l.length)]) : "";
}

/* ================= 搜图（照 QQ 大肥鱼 photo.mjs 的策略）================= */
// 三源：360 图库 → 必应（百度源要 playwright，桌宠没有 → 跳过）
// 八道过滤：发过的不发 / URL 特征过滤（插画站、水印站）/ 同站只取一张 / 下载失败跳过 /
//           < 8KB 缩略图不要 / 看文件头判真实格式 / GIF 不要 / 最短边 < 800 不要 / 最多试 count*20 个
// 另加实拍限定词（REAL_HINT）：搜「猫」→ 实际搜「猫 实拍 摄影」→ 不出二次元手绘
const SEARCH_SEEN_FILE = (() => { try { return path.join(HOME, "AppData", "Roaming", "大肥鱼桌宠", "scene-search-seen.json"); } catch (e) { return ""; } })();
const REAL_HINT = " 实拍 摄影";
const URL_BLOCK = /(anime|comic|cartoon|illustration|wallpaper|tupian|emoji|sticker|logo|watermark|shuiyin|biaobiao|app\d+|\/zt\/|\/pic\/)/i;
const SEARCH_RE = /(?:给|帮|请|你|我|麻烦)*(?:来|给|发|找|搜索|搜|要|查|放)(?:一下|一?下)?\s*(?:几|一|两|二|三|多)?\s*(?:张|个|点|些)?\s*([^\s，,。.!！?？]{1,12}?)(?:的)?(?:图|图片|照片)/;
const MINOR_BLOCK = /(幼|童|loli|萝莉|child|teen|小学生|中学生|未成年|正太|shota|小女孩|小男孩|学妹|学弟|jk|制服.*学生)/i;
export function askSearch(text) {
  const t = String(text || "");
  // 否定句不算（「别搜猫的图片」）
  if (/(不要|别|不用|甭|不想)[^。！？\n]{0,6}(搜|找|看|发|来|画)/.test(t)) return "";
  let m = t.match(SEARCH_RE);
  if (!m) m = t.match(/(?:想|要)看+.{0,3}?([^这那的\s，,。.!！?？]{1,10}?)(?:的)?(?:图|图片|照片)/);
  if (!m) return "";
  let kw = String(m[1] || "").replace(/[，,。.!！?？]/g, " ").trim();
  kw = kw.replace(/^(看+|来|给|张|个|点|些|这|那|搜|找)+/, "").trim();
  if (!kw || /^(个|张|这个|这张|那个|那张|一点|点|些|下|看看?|一?下|什么|啥)$/.test(kw)) return "";
  return kw.slice(0, 24);
}
function loadSeen() { try { return new Set(JSON.parse(fs.readFileSync(SEARCH_SEEN_FILE, "utf8"))); } catch (e) { return new Set(); } }
function saveSeen(set) { try { if (SEARCH_SEEN_FILE) fs.writeFileSync(SEARCH_SEEN_FILE, JSON.stringify([...set].slice(-800)), "utf8"); } catch (e) {} }
async function fromSo(kw) {
  const out = [];
  for (const pn of [20, 40]) {
    try {
      const u = "https://image.so.com/j?q=" + encodeURIComponent(kw) + "&src=srp&correct=" + encodeURIComponent(kw) + "&sn=0&pn=" + pn;
      const r = await fetch(u, { headers: { "User-Agent": UA, Referer: "https://image.so.com/" }, signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => ({}));
      for (const it of (j.list || [])) { const x = it.imgurl || it.downurl_true || it.thumb || ""; if (/^https?:/.test(x)) out.push(x); }
    } catch (e) {}
  }
  return out;
}
async function fromBing(kw) {
  const out = [];
  try {
    const r = await fetch("https://www.bing.com/images/search?q=" + encodeURIComponent(kw) + "&first=1", { headers: { "User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9" }, signal: AbortSignal.timeout(15000) });
    const html = await r.text();
    for (const m of html.matchAll(/murl&quot;:&quot;(https?[^&]+)&quot;/g)) out.push(m[1].replace(/&amp;/g, "&"));
  } catch (e) {}
  return out;
}
export async function searchPhotos(kw, count = 2, minSide = 800) {
  if (!kw) return [];
  if (MINOR_BLOCK.test(kw)) throw new Error("关键词不允许");
  const n = Math.min(6, Math.max(1, Number(count) || 2));
  const got = [];
  const seen = loadSeen();
  const hostCount = new Map();
  const maxTried = n * 20;         // 每一轮（限定词 / 原词）各自最多试 count*20 个
  let tried = 0;
  let srcUsed = "";
  for (const skw of [kw + REAL_HINT, kw]) {          // 先带实拍限定词；不够再按原词找
    if (got.length >= n) break;
    let triedLocal = 0;
    let urls = await fromSo(skw);
    let src = "360";
    if (!urls.length) { urls = await fromBing(skw); src = "bing"; }
    if (!urls.length) continue;
    srcUsed += (srcUsed ? "+" : "") + src + ":" + skw.trim();
    for (const u of urls) {
      if (got.length >= n || triedLocal >= maxTried) break;
      tried++; triedLocal++;
      if (seen.has(u)) continue;
      if (URL_BLOCK.test(u)) continue;
      let host = ""; try { host = new URL(u).hostname; } catch (e) { continue; }
      if ((hostCount.get(host) || 0) >= 1 && got.length >= 1) continue;   // 同站只取一张
      try {
        const ir = await fetch(u, { headers: { "User-Agent": UA, Referer: src.indexOf("bing") >= 0 ? "https://www.bing.com/" : "https://image.so.com/" }, signal: AbortSignal.timeout(15000) });
        if (!ir.ok) continue;
        const buf = Buffer.from(await ir.arrayBuffer());
        if (buf.length < 8000) continue;                    // 缩略图不要
        const dim = imgSize(buf);
        if (!dim) continue;                                 // 看文件头，不认识不要
        if (dim.type === "gif") continue;                   // 动图不要
        if (dim.w < minSide || dim.h < minSide) continue;    // 最短边 < 800 不要
        got.push(buf); seen.add(u); hostCount.set(host, (hostCount.get(host) || 0) + 1);
      } catch (e) {}
    }
  }
  saveSeen(seen);
  try { console.log("[search] " + kw + " · " + srcUsed + " · tried " + tried + " · got " + got.length + "/" + n); } catch (e) {}
  return got;
}

/* ================= 看图（云端视觉模型） ================= */
const VISION_PROMPT = "用中文说明这张图，分三点，别写小标题："
  + "1. 画面主体是什么（人物/物件/构图）。"
  + "2. 图里的文字，原样抄出来，一个字都别改。"
  + "3. 如果这是表情包或梗图：它想表达什么情绪、什么场合会用它、梗在哪（比如谐音、名场面、故意反差）。"
  + "总共 200 字以内，说人话，别用「这张图呈现了」这种腔调。";
export async function describeImage(buf) {
  if (!buf || !buf.length) throw new Error("图片是空的");
  if (buf.length > 6 * 1024 * 1024) throw new Error("图太大");
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) throw new Error("动图跳过");
  const dim = imgSize(buf);
  if (dim && (dim.w > 2400 || dim.h > 2400)) throw new Error("分辨率过大（" + dim.w + "x" + dim.h + "）");
  const key = qwenKey();
  if (!key) throw new Error("没有 qwencloud.key");
  const body = {
    model: "qwen3.8-omni-flash",
    max_tokens: 500,
    messages: [{ role: "user", content: [{ type: "text", text: VISION_PROMPT }, { type: "image_url", image_url: { url: "data:" + guessMime(buf) + ";base64," + buf.toString("base64") } }] }],
  };
  const r = await fetch(QWEN_BASE + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw new Error("视觉接口 " + r.status);
  const j = await r.json();
  return String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "").trim();
}
