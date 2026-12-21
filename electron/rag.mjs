// Project Fatfish · RAG 记忆检索（本地 BM25，零依赖）
// 语料 = 她的记忆文件夹（memory/*.md，含日记）+ user-profile.md + chat-persona.txt + facts 表
// 中文按 bigram 切，英文/数字按词切；BM25 打分取 topK → 拼进 system（ai.mjs 注入）
import fs from "node:fs";
import path from "node:path";

const MAX_FILE_BYTES = 200 * 1024;
const CHUNK_CHARS = 420;
const CHUNK_OVERLAP = 80;

export function tokenize(text) {
  const s = String(text || "").toLowerCase();
  const out = [];
  const words = s.match(/[a-z0-9_]{2,}/g) || [];
  for (const w of words) out.push(w);
  const hanSegs = s.replace(/[^\u4e00-\u9fff]+/g, " ").trim().split(/\s+/).filter(Boolean);
  for (const seg of hanSegs) {
    if (seg.length === 1) { out.push(seg); continue; }
    for (let i = 0; i < seg.length - 1; i++) out.push(seg.slice(i, i + 2));
  }
  return out;
}

export function chunkText(text) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const chunks = [];
  let cur = "";
  for (const ln of lines) {
    if (!ln.trim()) { if (cur.trim()) { chunks.push(cur.trim()); cur = ""; } continue; }
    if ((cur + "\n" + ln).length > CHUNK_CHARS && cur.trim()) {
      chunks.push(cur.trim());
      cur = cur.slice(Math.max(0, cur.length - CHUNK_OVERLAP));
    }
    cur += (cur ? "\n" : "") + ln;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks.filter((c) => c.length > 8);
}

export function collectDocs(userData, { facts = [] } = {}) {
  const docs = []; // { source, text }
  const tryFile = (p, source) => {
    try { const st = fs.statSync(p); if (st.isFile() && st.size > 0 && st.size <= MAX_FILE_BYTES) docs.push({ source, text: fs.readFileSync(p, "utf8") }); } catch {}
  };
  try {
    const md = path.join(userData, "memory");
    const walk = (dir, rel, depth) => {
      if (depth > 4) return;
      for (const x of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, x.name), r2 = rel ? rel + "/" + x.name : x.name;
        if (x.isDirectory()) walk(abs, r2, depth + 1);
        else if (/\.md$/i.test(x.name)) tryFile(abs, "记忆/" + r2);
      }
    };
    if (fs.existsSync(md)) walk(md, "", 0);
  } catch {}
  tryFile(path.join(userData, "user-profile.md"), "用户档案");
  tryFile(path.join(userData, "chat-persona.txt"), "人设");
  for (const f of facts || []) { const t = (f.key || "") + "：" + (f.value || ""); if (t.trim() !== "：") docs.push({ source: "记得的事", text: t }); }
  return docs;
}

export function ragSearch({ userData, query, facts = [], topK = 5, maxChars = 1300 } = {}) {
  const t0 = Date.now();
  const qTokens = tokenize(query);
  if (!qTokens.length) return { ok: true, hits: [], ms: 0 };
  const docs = collectDocs(userData, { facts });
  if (!docs.length) return { ok: true, hits: [], ms: Date.now() - t0 };
  // 建 chunk 语料
  const corpus = []; // { source, text, tokens:Map }
  for (const d of docs) {
    for (const c of chunkText(d.text)) {
      const toks = tokenize(c);
      const tf = new Map();
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
      corpus.push({ source: d.source, text: c, tf, len: toks.length });
    }
  }
  if (!corpus.length) return { ok: true, hits: [], ms: Date.now() - t0 };
  // df
  const df = new Map();
  for (const c of corpus) for (const t of c.tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  const N = corpus.length, avgdl = corpus.reduce((a, c) => a + c.len, 0) / N || 1;
  const k1 = 1.5, b = 0.75;
  const qtf = new Map();
  for (const t of qTokens) qtf.set(t, (qtf.get(t) || 0) + 1);
  const scored = [];
  for (const c of corpus) {
    let s = 0;
    for (const [t, qn] of qtf) {
      const f = c.tf.get(t); if (!f) continue;
      const idf = Math.log(1 + (N - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5));
      s += qn * idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * c.len / avgdl));
    }
    if (s > 0) scored.push({ source: c.source, text: c.text, score: s });
  }
  scored.sort((a, b2) => b2.score - a.score);
  const hits = [];
  let used = 0;
  for (const h of scored) {
    if (hits.length >= topK) break;
    if (used + h.text.length > maxChars && hits.length >= 1) break;
    hits.push({ source: h.source, text: h.text.slice(0, 500), score: +h.score.toFixed(2) });
    used += h.text.length;
  }
  return { ok: true, hits, ms: Date.now() - t0, corpus: corpus.length };
}

export function ragLine(hits) {
  if (!hits || !hits.length) return "";
  return "\n\n# 相关记忆（按他这句话从知识库里检索到的片段，用的上就用，用不上别硬套，别念出处）\n" +
    hits.map((h) => "- [" + h.source + "] " + h.text.replace(/\n/g, " ").slice(0, 400)).join("\n");
}
