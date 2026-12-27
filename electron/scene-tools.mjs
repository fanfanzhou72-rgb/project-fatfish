// scene-tools.mjs —— 场景聊天扩展：表情包 / 看图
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
  if (dim && (dim.w < 12 || dim.h < 12)) throw new Error("图太小（" + dim.w + "x" + dim.h + "）");   // 视觉接口要求宽高 >10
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
