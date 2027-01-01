// Project Fatfish 肥鱼计划 · 长期记忆（主进程侧 · node:sqlite）
// 为什么不用 better-sqlite3：Electron 45 的 NODE_MODULE_VERSION 是 150，原生模块必须按 ABI 重编；
// node:sqlite 是内置模块（Electron 45 = Node 24.22.2 / SQLite 3.53.4 实测可用），零安装、零重编。
// 表：messages(id, role, content, ts) / facts(id, "key", value, ts)
// 上下文窗口裁剪：system（人设 + 全部 facts）+ 最近 N 轮消息；更老的消息留在库里不删，只是不进上下文。
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

// 单条消息进上下文时的字数上限：桌宠聊天偶尔会贴长文，防止一条把窗口顶爆
const MAX_MSG_CHARS = 2000;

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS messages (",
  "  id      INTEGER PRIMARY KEY AUTOINCREMENT,",
  "  role    TEXT    NOT NULL,",
  "  content TEXT    NOT NULL,",
  "  ts      INTEGER NOT NULL",
  ");",
  "CREATE INDEX IF NOT EXISTS idx_messages_id ON messages(id);",
  "CREATE TABLE IF NOT EXISTS facts (",
  "  id      INTEGER PRIMARY KEY AUTOINCREMENT,",
  '  "key"   TEXT    NOT NULL UNIQUE,',
  "  value   TEXT    NOT NULL,",
  "  ts      INTEGER NOT NULL",
  ");",
  "CREATE INDEX IF NOT EXISTS idx_facts_ts ON facts(ts);",
  "CREATE TABLE IF NOT EXISTS summaries (",
  "  id          INTEGER PRIMARY KEY AUTOINCREMENT,",
  "  kind        TEXT    NOT NULL,",
  '  "key"       TEXT    NOT NULL,',
  "  content     TEXT    NOT NULL,",
  "  from_msg_id INTEGER NOT NULL DEFAULT 0,",
  "  to_msg_id   INTEGER NOT NULL DEFAULT 0,",
  "  ts          INTEGER NOT NULL",
  ");",
  "CREATE INDEX IF NOT EXISTS idx_summaries_kind ON summaries(kind, \"key\");",
].join("\n");

// node:sqlite 返回的是 null 原型对象，直接丢给 IPC 的结构化克隆不保险，统一转成普通对象
const msgRow = (r) => (r ? { id: Number(r.id), role: String(r.role), content: String(r.content), ts: Number(r.ts) } : null);
const factRow = (r) => (r ? { id: Number(r.id), key: String(r.key), value: String(r.value), ts: Number(r.ts), weight: r.weight == null ? 0.5 : Number(r.weight) } : null);
const factWeightFor = (k, v) => (/(名字|称呼|生日|纪念日|喜欢|讨厌|过敏|怕|家人|宠物|忌口|作息|习惯)/.test(String(k) + " " + String(v)) ? 0.9 : 0.5);

// 打开（或新建）记忆库。dbPath 由调用方给：主进程用 userData，测试用临时目录
export function openMemory(dbPath, { log = () => {} } = {}) {
  try { fs.mkdirSync(path.dirname(dbPath), { recursive: true }); } catch {}

  const db = new DatabaseSync(dbPath);
  // WAL：写的时候不挡读；个别环境（网络盘/权限）开不起来不算致命，退回默认日志模式
  try { db.exec("PRAGMA journal_mode = WAL;"); } catch (e) { log("WAL 开启失败，退回默认模式", String(e)); }
  db.exec(SCHEMA);
  // 0.5.1 记忆重要度：weight（0~1，>=0.8 = 永不删）+ last（最后一次碰它）
  try { db.exec("ALTER TABLE facts ADD COLUMN weight REAL DEFAULT 0.5"); } catch (e) {}
  try { db.exec("ALTER TABLE facts ADD COLUMN last INTEGER DEFAULT 0"); } catch (e) {}

  const stInsertMsg = db.prepare("INSERT INTO messages(role, content, ts) VALUES(?, ?, ?)");
  const stRecent = db.prepare("SELECT id, role, content, ts FROM messages ORDER BY id DESC LIMIT ?");
  const stCountMsg = db.prepare("SELECT COUNT(*) AS n FROM messages");
  const stUpsertFact = db.prepare(
    'INSERT INTO facts("key", value, ts, weight, last) VALUES(?, ?, ?, ?, ?) ' +
    'ON CONFLICT("key") DO UPDATE SET value = excluded.value, ts = excluded.ts, last = excluded.last, weight = excluded.weight'
  );
  const stFacts = db.prepare('SELECT id, "key" AS key, value, ts, weight, last FROM facts ORDER BY weight DESC, ts DESC, id DESC');
  const stDelFact = db.prepare('DELETE FROM facts WHERE "key" = ?');
  const stClearMsg = db.prepare("DELETE FROM messages");
  const stGetSummary = db.prepare('SELECT id, kind, "key" AS skey, content, from_msg_id, to_msg_id, ts FROM summaries WHERE kind = ? AND "key" = ? ORDER BY id DESC LIMIT 1');
  // 每个 (kind, key) 只留最新一条：先删再插，比 ON CONFLICT 少一个 UNIQUE 索引依赖
  const stDelSummary = db.prepare('DELETE FROM summaries WHERE kind = ? AND "key" = ?');
  const stPutSummary = db.prepare('INSERT INTO summaries(kind, "key", content, from_msg_id, to_msg_id, ts) VALUES(?, ?, ?, ?, ?, ?)');
  const stMsgsAfter = db.prepare("SELECT id, role, content, ts FROM messages WHERE id > ? ORDER BY id ASC");

  const api = {
    dbPath,

    // 写一条消息（user / assistant）；空内容直接忽略
    appendMessage(role, content) {
      const r = String(role || "").trim();
      const c = String(content ?? "");
      if (!r || !c) return null;
      const ts = Date.now();
      const info = stInsertMsg.run(r, c, ts);
      return { id: Number(info.lastInsertRowid), role: r, content: c, ts };
    },

    // 最近 n 条，按时间正序返回（老的在前，可以直接拼进 messages 数组）
    recentMessages(n = 20) {
      const lim = Math.max(1, Math.min(500, Math.floor(n) || 20));
      const rows = stRecent.all(lim) || [];
      return rows.map(msgRow).reverse();
    },

    countMessages() {
      const r = stCountMsg.get();
      return r ? Number(r.n) : 0;
    },

    // fact 同 key 覆盖（「用户的名字」只会有一条），不是追加
    upsertFact(key, value) {
      const k = String(key || "").trim();
      const v = String(value ?? "").trim();
      if (!k || !v) return null;
      const ts = Date.now();
      stUpsertFact.run(k, v, ts, factWeightFor(k, v), ts);
      return { key: k, value: v, ts };
    },
    /** 遗忘：不重要的（weight < 0.8）30 天没碰就删；重要的永不删 */
    pruneFacts() {
      try {
        const now = Date.now();
        const rows = db.prepare('SELECT id, weight, last, ts FROM facts').all() || [];
        let n = 0;
        for (const r of rows) {
          const w = r.weight == null ? 0.5 : Number(r.weight);
          if (w >= 0.8) continue;
          const last = Number(r.last) || Number(r.ts) || now;
          if ((now - last) > 30 * 86400000) { db.prepare('DELETE FROM facts WHERE id = ?').run(r.id); n++; }
        }
        return n;
      } catch (e) { return 0; }
    },

    getFacts() {
      return (stFacts.all() || []).map(factRow);
    },

    deleteFact(key) {
      const info = stDelFact.run(String(key || ""));
      return Number(info.changes) > 0;
    },

    clearMessages() {
      const info = stClearMsg.run();
      stDelSummary.run("chat", "main");
      return Number(info.changes);
    },

    /** 取某类摘要（kind: "chat" | "diary"，key: 对话用 "main"，日记用日期） */
    getSummary(kind, key) {
      const r = stGetSummary.get(String(kind), String(key));
      if (!r) return null;
      return {
        id: Number(r.id), kind: String(r.kind), key: String(r.skey),
        content: String(r.content),
        from: Number(r.from_msg_id), to: Number(r.to_msg_id), ts: Number(r.ts),
      };
    },

    /** 存摘要（同 kind + key 只留最新一条） */
    saveSummary({ kind, key, content, from = 0, to = 0 }) {
      const k = String(kind || "").trim();
      const kk = String(key || "").trim();
      const ct = String(content || "").trim();
      if (!k || !kk || !ct) return null;
      const ts = Date.now();
      stDelSummary.run(k, kk);
      stPutSummary.run(k, kk, ct, Number(from) || 0, Number(to) || 0, ts);
      return { kind: k, key: kk, content: ct, from, to, ts };
    },

    /** 取 id 大于 afterId 的所有消息（正序）—— 摘要用 */
    messagesAfter(afterId = 0) {
      return (stMsgsAfter.all(Number(afterId) || 0) || []).map(msgRow);
    },

    /**
     * 读最近一天的日记。
     * 超过 limit 字就截断并标注 —— 完整版靠 summarizeDiary 生成的摘要在上层顶上。
     */
    recentDiary(limit = 1500) {
      // 日记在 <userData>/memory/<日期>.md，而 dbPath 是 <userData>/memory.sqlite，
      // 所以 dirname 之后还要再进一层 memory —— 少这一层就会读到 0 字。
      const dir = path.join(path.dirname(dbPath), "memory");
      const d = new Date();
      const key = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
      const f = path.join(dir, key + ".md");
      if (!fs.existsSync(f)) return { key, text: "", chars: 0 };
      let t = "";
      try { t = fs.readFileSync(f, "utf8"); } catch { return { key, text: "", chars: 0 }; }
      const chars = t.length;
      const stamp = Math.trunc(fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs || 0);
      const lim = Math.max(200, Math.floor(limit) || 1500);
      if (chars > lim) {
        t = t.slice(0, lim) + "\n…（今天还有 " + (chars - lim) + " 字没读）";
      }
      return { key, text: t, chars, stamp };
    },

    /**
     * 上下文窗口，三层：
     *   L0  system（人设）
     *   L1  facts 表 + 最近一天的日记
     *   L2  老对话摘要（有的话）
     *   L3  最近若干轮原文
     *
     * 顺序不是随便排的：摘要必须紧跟人设和 facts，放在原文之后等于没写
     * （实测过：同样内容放在 system 尾部，模型几乎不理会）。
     *
     * L3 的轮数会自适应：有摘要 → 缩到 4 轮（更早的已经压过了）；
     * 没摘要 → 用 turns（默认 8 轮），保证不比旧版少。
     */
    buildContext({ system = "", turns = 8, diaryChars = 1500 } = {}) {
      const facts = api.getFacts();
      const factLines = facts.length
        ? facts.map((f) => "- " + f.key + "：" + f.value).join("\n")
        : "（暂时没有记下什么）";

      const parts = [
        String(system || "").trim(),
        "\n\n# 你记得的事（长期记忆，跨会话保留）\n" + factLines,
      ];

      const diary = api.recentDiary(diaryChars);
      const diarySm = api.getSummary("diary", diary.key);
      // 有摘要就用摘要，不再塞截断版 —— 两个都放等于同一件事说两遍，白烧 1500 字
      if (diarySm && diarySm.content && diary.stamp && diarySm.to === diary.stamp && diarySm.from === diary.chars) {
        parts.push("\n\n# 今天的事（摘要，日期 " + diary.key + "）\n" + diarySm.content);
      } else if (diary.text) {
        parts.push("\n\n# 今天的事（你自己记的，日期 " + diary.key + "）\n" + diary.text);
      }

      // L2：老对话摘要
      const chatSm = api.getSummary("chat", "main");
      if (chatSm && chatSm.content) {
        parts.push("\n\n# 之前的对话摘要（压缩过的，不确定就再查一遍）\n" + chatSm.content);
      }

      const messages = [{ role: "system", content: parts.join("") }];

      // L3：最近若干轮原文
      const hasSummary = !!(chatSm && chatSm.content);
      const l3Turns = hasSummary ? 4 : Math.max(1, Math.floor(turns) || 8);
      const recent = hasSummary ? api.recentMessages(48).filter(m => m.id > chatSm.to) : api.recentMessages(l3Turns * 2);
      for (const m of recent) {
        // 只放 user / assistant：历史里不该出现 system
        if (m.role !== "user" && m.role !== "assistant") continue;
        // __pet_internal__ 是给 LLM 看的内部上下文（执行记录），标记本身要去掉，
        // 否则模型会以为那是个协议前缀、开始在回复里模仿它。
        let raw = String(m.content || "");
        if (raw.startsWith("__pet_internal__")) raw = raw.slice("__pet_internal__".length);
        const text = raw.length > MAX_MSG_CHARS
          ? raw.slice(0, MAX_MSG_CHARS) + "\n…（截断，原文 " + raw.length + " 字）"
          : raw;
        messages.push({ role: m.role, content: text });
      }
      return messages;
    },

    stats() {
      return { dbPath, messages: api.countMessages(), facts: api.getFacts().length };
    },

    close() {
      try { db.close(); } catch (e) { log("关闭记忆库失败", String(e)); }
    },
  };

  log("sqlite 就绪", dbPath, "· 消息", api.countMessages(), "条 · 事实", api.getFacts().length, "条");
  return api;
}

/**
 * 把老对话压成要点，写进 summaries(kind='chat', key='main')。
 *
 * 只压「不在 L3 窗口里」的部分：留最近 8 条不动，其余进摘要。
 * 这样摘要和原文不会重叠，L3 缩到 4 轮也不会丢东西。
 */
/**
 * 从模型返回里挑出摘要正文。
 * askJson 强制 JSON，字段名它自己会选（content / text / summary / 摘要 / result 都见过），
 * 所以这里按常见优先级挨个试，最后退回「把整个对象拼成字符串」。
 */
function pickSummaryText(r) {
  if (!r) return "";
  if (typeof r === "string") return r.trim();

  // askJson 在模型不吐 JSON 时会包成 { tool: "parse_error", args: { raw: "原文" } }
  // 摘要这种纯文本任务几乎必然走这条路，raw 里才是真正的内容
  if (r.tool === "parse_error" && r.args && typeof r.args.raw === "string") {
    const raw = r.args.raw.trim();
    if (raw) return raw;
  }
  const keys = ["content", "text", "summary", "摘要", "result", "output", "要点"];
  for (const k of keys) {
    const v = r[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  // 对象里只有一个字符串字段时直接用它
  const vals = Object.values(r).filter((v) => typeof v === "string" && v.trim());
  if (vals.length === 1) return String(vals[0]).trim();
  // 实在没有就整体序列化（至少不丢信息）
  try { return JSON.stringify(r).slice(0, 800); } catch { return ""; }
}

export async function summarizeChat(api, { ask, log = () => {}, keepRecent = 8 } = {}) {
  if (typeof ask !== "function") return { skipped: "没有 ask 回调" };

  const prev = api.getSummary("chat", "main");
  const covered = prev ? prev.to : 0;
  const all = api.messagesAfter(covered);
  if (all.length <= keepRecent + 4) return { skipped: "消息不够多（" + all.length + " 条）" };

  const batch = all.slice(0, all.length - keepRecent);
  const text = batch
    .map((m) => m.role + "：" + String(m.content || "").replace(/\s+/g, " ").slice(0, 400))
    .join("\n");

  // 把旧摘要一起喂进去让模型重压 —— 直接拼接只会越接越长（实测 744→969→1191），
  // 那不是压缩，是堆叠。重压一次才能真的保持在 300~500 字。
  const userContent = prev && prev.content
    ? "【已有的旧摘要，需要和下面新内容一起重压】\n" + prev.content + "\n\n【新对话】\n" + text
    : text;

  const r = await ask([
    {
      role: "system",
      content:
        "你是对话摘要器。把下面的内容压成 500 字以内的要点，只写事实，分四块：\n" +
        "1) 用户的核心要求是什么\n" +
        "2) 已经做完了什么（带具体结果、数字、路径）\n" +
        "3) 还没做什么\n" +
        "4) 踩过什么坑、试过什么行不通的办法\n" +
        "如果给了「已有的旧摘要」，把它和新内容合并成一份新的完整摘要，不要简单拼接，" +
        "重复的合并、过时的删掉。不要写评价、不要编造没出现过的信息。",
    },
    { role: "user", content: userContent },
  ]);

  const content = pickSummaryText(r).slice(0, 900);
  if (!content) return { skipped: "摘要为空", raw: JSON.stringify(r || {}).slice(0, 200) };

  const merged = content;

  const from = prev ? prev.from : batch[0].id;
  const to = batch[batch.length - 1].id;
  if (!api.messagesAfter(to - 1).some(m => m.id === to)) return { skipped: "对话已清空" };
  api.saveSummary({ kind: "chat", key: "main", content: merged, from, to });
  log("[memory] 对话摘要", batch.length + " 条 → " + merged.length + " 字");
  return { ok: true, from, to, chars: merged.length, batched: batch.length };
}

/**
 * 把今天的长日记压成要点，写进 summaries(kind='diary', key=日期)。
 * 日记短于 limit 时不压（原文更有味道）。
 */
export async function summarizeDiary(api, { ask, log = () => {}, limit = 1500 } = {}) {
  if (typeof ask !== "function") return { skipped: "没有 ask 回调" };

  const d = api.recentDiary(limit);
  if (!d.text || d.chars <= limit) return { skipped: "日记不长（" + d.chars + " 字），不用压" };

  // 读完整日记（recentDiary 只给了截断版）
  let full = d.text;
  try {
    const p = path.join(path.dirname(api.dbPath), "memory", d.key + ".md");
    full = fs.readFileSync(p, "utf8");
  } catch {}

  const r = await ask([
    {
      role: "system",
      content:
        "把下面这一天的日记压成 400 字以内的要点，只写事实：\n" +
        "1) 用户今天做了什么、说了什么重要的事\n" +
        "2) 用户的状态（情绪、作息、身体状况）\n" +
        "3) 你和用户之间发生了什么值得记的\n" +
        "按时间顺序，一行一条，不要写评价。",
    },
    { role: "user", content: full.slice(0, 12000) },
  ]);

  const content = pickSummaryText(r).slice(0, 900);
  if (!content) return { skipped: "摘要为空", raw: JSON.stringify(r || {}).slice(0, 200) };

  api.saveSummary({ kind: "diary", key: d.key, content, from: d.chars, to: d.stamp });
  log("[memory] 日记摘要", d.key, d.chars + " 字 → " + content.length + " 字");
  return { ok: true, key: d.key, chars: content.length, srcChars: d.chars };
}

/**
 * 解析并剥离回复里的 [MEM:...] 标记（她自己提炼的事实）。
 * 返回 { clean, mems }，调用方把 mems 逐条 upsertFact 掉。
 */
export function extractMem(text) {
  const s = String(text || "");
  const mems = [];
  for (const m of s.matchAll(/\[MEM[:：]\s*([^\]]{1,120})\]/g)) {
    const v = String(m[1] || "").trim();
    if (v) mems.push(v);
  }
  const clean = s.replace(/\[MEM[:：][^\]]*\]/g, "").replace(/\n{3,}/g, "\n\n").trim();
  return { clean, mems };
}
