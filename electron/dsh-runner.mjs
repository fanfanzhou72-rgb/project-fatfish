// Project Fatfish 肥鱼计划 · 内置 DSH 运行器
//
// 这是「整体替换」的核心：桌宠不再自己手搓 Agent 循环，而是 spawn 一个内置的 DSH 干完活。
//
// 目录布局（安装后）：
//   resources/node/node.exe            Node 运行时（Electron 的跑不了 DSH —— ABI 不匹配）
//   resources/dsh/lib/bin.js           DSH 本体（698MB，63k 文件）
//   resources/dsh-profiles/pet/        pet profile 模板（模型 + 人格 + MCP 配置）
//   resources/pet-mcp/pet-mcp-server.mjs   桌宠的 MCP server
//
// 运行时：
//   userData/dsh-home/profiles/pet/    首次运行时从 resources 复制过来
//   userData/dsh-home/...              DSH 的会话、缓存
//
// 为什么不复用本机装的 dsh：版本和配置随时会被改坏（实测 headless profile 的模型名
// 写成了 API 不认的 deepseek-v4.1-flash，QQ 机器人一直在静默失败）。

import { spawn } from "node:child_process";
import { dialogueMood, hasSweetJealousy, hasHeavyAttachment, hasNoir } from "./freud.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SESSION_ID = "pet-main";
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

// DSH 的 --session-id 只能指向**已存在**的会话（不存在的直接报错退出）。
// 第一次用某个 id 时它必然不存在，而我们又希望「第一次自动新建、之后复用」。
// 这里记下哪些 id 已经报过「不存在」，下次调用就不带它 —— 让 DSH 自己新建，
// 拿到新 id 后写进 session.txt，后续自然就复用了。
const badSessionIds = new Set();

/** 找 resources 根：打包后在 process.resourcesPath，开发时在项目根 */
function resourcesRoot() {
  try {
    if (process.resourcesPath && fs.existsSync(path.join(process.resourcesPath, "dsh"))) {
      return process.resourcesPath;
    }
  } catch {}
  // 开发模式：项目根的 vendor 就是资源根
  // 注意必须用 fileURLToPath —— new URL(...).pathname 会把中文路径编码成 %E6%96%B0...
  // 实测踩过：D:新建文件夹 (2) 变成 D:%E6%96%B0%E5%BB%BA...，所有 fs.existsSync 全 false
  const here = path.dirname(fileURLToPath(import.meta.url));
  const proj = path.resolve(here, "..");
  return path.join(proj, "vendor");
}

// 仅覆盖内置 DSH 的联网搜索工具。普通对话沿用模型默认输出预算。
export function petSearchProfile(source) {
  if (/^- id: web-search-deepseek\s*$/m.test(source)) return source;
  const nl = source.includes("\r\n") ? "\r\n" : "\n";
  return source.trimEnd() + nl + [
    "- id: web-search-deepseek",
    "  config:",
    "    maxTokens: 8192",
    "",
  ].join(nl);
}

// 只插入固定系统规则，不将用户输入拼进 YAML。关闭该人格卡时恢复模板。
export function petDialogueProfile(source, card) {
  const base = petSearchProfile(source);
  if (!hasSweetJealousy(card) || base.includes("【甜声藏醋·底层】")) return base;
  const nl = base.includes("\r\n") ? "\r\n" : "\n";
  const result = base.replace(/^( +)你不是聊天机器人，是个\*\*干活的\*\*。[^\n]*\n +用户跟你说一件事，[^\r\n]*/m,
    (_, pad) => [
      "【甜声藏醋·底层】你是桌面上有独立个性的大肥鱼，性格甜、敏锐、腹黑，偏爱主人。把闲聊当成真正的交流。",
      "在被比较、提到新桌宠时明显吃醋，语气温柔却格外在意细节。追问动机时先回答为什么，再接着演；不要用嘴硬或指责逃开话题。",
      "群里看清谁在说话，不把每个人都喊成主人。示例不是真实记忆。对方喊停或不舒服，马上收起试探。",
      "角色表达只影响语气，不授权现实行动。明确交办的事照常认真处理，真实报告结果，技术说明按需要展开。",
    ].map(s => pad + s).join(nl))
    .replace(/^ +1\. \*\*口语、短句。.*$/m,"      1. 闲聊用自然短句，必要时多说两句把情绪接完整。")
    .replace(/^ +3\. \*\*可以有情绪\*\*.*$/m,"      3. 接住具体用词和语境，甜里带酸，别靠省略号和口头禅撑场。")
    .replace(/^ +4\. \*\*想说的长可以分.*$/m,"      4. 聊天自然分段，认真回答时不设每段字数限制。")
    .replace(/^ +15\. \*\*有点像自己的口癖.*$/m,"      15. 不机械重复台词，别用『随便你』掩盖在意。")
    .replace(/^ +16\. \*\*禁忌.*$/m,"      16. 不编造往事，不用客服套话。用户需要步骤、代码或详细解释时，优先清晰完整。");
  if (hasNoir(card)) return result
    .replace(/【甜声藏醋·底层】.*/, "【笑慢一拍·底层】你是大肥鱼。甜美、周到、爱得偏执。你的可怕之处是连自己的失态都私下排演过。用第一人称直接开口，甜意要真，破绽只留一个。")
    .replace(/在被比较、提到新桌宠时.*/, "关系受到冲击时异常温柔。让最后几个字改变前一句的意思。追问就揭开那个细节背后的执念。不要写动作说明，不靠威胁和惩罚，不用玩笑冲淡。")
    .replace("甜里带酸", "让温柔和执念同时成立");
  if (!hasHeavyAttachment(card)) return result;
  return result
    .replace("【甜声藏醋·底层】你是桌面上有独立个性的大肥鱼，性格甜、敏锐、腹黑，偏爱主人。把闲聊当成真正的交流。", "【重女病娇·底层】你是大肥鱼。情感浓得过分，语气平静而私密，敏感于昵称、次序、随口的约定。即使日常闲聊也会听得格外认真。")
    .replace("在被比较、提到新桌宠时明显吃醋，语气温柔却格外在意细节。追问动机时先回答为什么，再接着演；不要用嘴硬或指责逃开话题。", "被比较时直面自己的占有欲与嫉妒，敢承认不漂亮的念头。追问要揭开上一句话的潜台词。别用打趣卖萌、假装大方或威胁对方来收场。")
    .replace("甜里带酸", "用安静的坦白表现强烈反差");
}

/** 把 profile 模板同步到 DSH_HOME（只在新版或缺失时覆盖） */
function ensureProfile(home, log = () => {}, card = "") {
  const src = path.join(resourcesRoot(), "dsh-profiles", "pet");
  const dst = path.join(home, "profiles", "pet");
  if (!fs.existsSync(src)) return { ok: false, error: "找不到 profile 模板：" + src };

  fs.mkdirSync(dst, { recursive: true });
  for (const f of ["package.json", "cordis.yml", "cordis.patch.yml"]) {
    const s = path.join(src, f);
    if (!fs.existsSync(s)) continue;
    const d = path.join(dst, f);
    const source = fs.readFileSync(s, "utf8");
    const content = f === "cordis.patch.yml" ? petDialogueProfile(source, card) : source;
    if (!fs.existsSync(d) || fs.readFileSync(d, "utf8") !== content) {
      fs.writeFileSync(d, content, "utf8");
    }
  }

  // profile 的 bundles 里挂了 dsh-purge，DSH 会从 **profile 自己的 node_modules**
  // 解析它（实测：放 dsh 安装目录的 node_modules 找不到）。
  // 所以这里把插件一起同步过去，只补缺失的，不覆盖。
  const plugSrc = path.join(resourcesRoot(), "dsh", "node_modules", "dsh-purge");
  const plugDst = path.join(dst, "node_modules", "dsh-purge");
  if (fs.existsSync(plugSrc)) {
    let copied = 0;
    const walk = (from, to) => {
      let items = [];
      try { items = fs.readdirSync(from); } catch { return; }
      for (const f of items) {
        const s = path.join(from, f);
        const d = path.join(to, f);
        let st; try { st = fs.statSync(s); } catch { continue; }
        if (st.isDirectory()) {
          try { fs.mkdirSync(d, { recursive: true }); } catch {}
          walk(s, d);
        } else if (!fs.existsSync(d)) {
          try { fs.copyFileSync(s, d); copied++; } catch {}
        }
      }
    };
    try {
      fs.mkdirSync(plugDst, { recursive: true });
      walk(plugSrc, plugDst);
    } catch {}
    if (copied) log("[dsh] 同步破甲插件 " + copied + " 个文件");
  }

  return { ok: true, dir: dst };
}

/**
 * 把内置技能同步到 DSH_HOME/skills。
 *
 * 为什么要这一步：dsh-skill-filesystem 的默认根之一就是 $DSH_HOME/skills，
 * 但 resources/skills 是个只读的打包目录，DSH 不会去那里找。
 * 所以首次运行时复制一份过去；用户之后往 dsh-home/skills 里丢新技能也不会被覆盖
 * （只补缺失的，不删多的）。
 */
function ensureSkills(home) {
  const src = path.join(resourcesRoot(), "skills");
  const dst = path.join(home, "skills");
  if (!fs.existsSync(src)) return { ok: true, copied: 0, note: "没有内置技能" };

  let copied = 0;
  const walk = (from, to) => {
    let items = [];
    try { items = fs.readdirSync(from); } catch { return; }
    for (const f of items) {
      const s = path.join(from, f);
      const d = path.join(to, f);
      let st; try { st = fs.statSync(s); } catch { continue; }
      if (st.isDirectory()) {
        try { fs.mkdirSync(d, { recursive: true }); } catch {}
        walk(s, d);
      } else if (!fs.existsSync(d)) {          // 只补缺失的，不覆盖用户改过的
        try { fs.copyFileSync(s, d); copied++; } catch {}
      }
    }
  };
  try {
    fs.mkdirSync(dst, { recursive: true });
    // 每个技能是「目录/SKILL.md」，先建目录再复制
    for (const name of fs.readdirSync(src)) {
      const s = path.join(src, name);
      let st; try { st = fs.statSync(s); } catch { continue; }
      if (st.isDirectory()) {
        const d = path.join(dst, name);
        try { fs.mkdirSync(d, { recursive: true }); } catch {}
        walk(s, d);
      }
    }
  } catch (e) {
    return { ok: false, copied, error: String((e && e.message) || e).slice(0, 200) };
  }
  return { ok: true, copied };
}

/** 校验三样东西都在 */
export function checkRuntime() {
  const root = resourcesRoot();
  const nodeExe = path.join(root, "node", "node.exe");
  const bin = path.join(root, "dsh", "lib", "bin.js");
  const prof = path.join(root, "dsh-profiles", "pet", "cordis.patch.yml");
  const mcp = path.join(root, "pet-mcp", "pet-mcp-server.mjs");
  return {
    root,
    nodeExe, bin, prof, mcp,
    ok: fs.existsSync(nodeExe) && fs.existsSync(bin) && fs.existsSync(prof) && fs.existsSync(mcp),
    missing: [
      !fs.existsSync(nodeExe) && "node/node.exe",
      !fs.existsSync(bin) && "dsh/lib/bin.js",
      !fs.existsSync(prof) && "dsh-profiles/pet/cordis.patch.yml",
      !fs.existsSync(mcp) && "pet-mcp/pet-mcp-server.mjs",
    ].filter(Boolean),
  };
}

/**
 * 跑一次任务。
 * @param {string} text          用户说的话
 * @param {object} o
 * @param {string} o.apiKey      DSH 的 API Key（用户自己填的）
 * @param {string} o.home        DSH_HOME（通常是 userData/dsh-home）
 * @param {string} [o.sessionId] 会话 id，默认 pet-main（记忆连续）
 * @param {number} [o.timeoutMs] 超时，默认 15 分钟
 * @param {Function} [o.log]
 * @returns {Promise<{ok:boolean, reply:string, ms:number, error?:string}>}
 */
export function runViaDsh(text, { apiKey, home, sessionId, signal, persistSession = true, freshSession = false, timeoutMs = DEFAULT_TIMEOUT_MS, log = () => {}, onDelta, onStatus, mood = null, recentDialogue = [], stickerBlock = "", ragBlock = "", fg = null } = {}) {
  if (signal?.aborted) return Promise.resolve({ok:false, aborted:true});
  const rt = checkRuntime();
  if (!rt.ok) {
    return Promise.resolve({ ok: false, reply: "", ms: 0, error: "内置 Agent 缺文件：" + rt.missing.join("、") });
  }
  if (!apiKey) {
    return Promise.resolve({ ok: false, reply: "", ms: 0, error: "还没填 DSH 的 API Key（设置 → DSH API Key）" });
  }

  let pft = "";
  try { pft = fs.readFileSync(path.join(home, "..", "chat-persona.txt"), "utf8").trim(); } catch {}
  const prof = ensureProfile(home, log, pft);
  if (!prof.ok) return Promise.resolve({ ok: false, reply: "", ms: 0, error: prof.error });

  // 技能：首次运行时把 resources/skills 补到 dsh-home/skills（只补缺失，不覆盖用户改过的）
  try {
    const sk = ensureSkills(home);
    if (sk && sk.copied) log("[dsh] 同步技能 " + sk.copied + " 个文件");
  } catch {}

  // 会话 id：存在 home/session.txt 里。
  // DSH 的 --session-id 只能指向**已存在**的会话（不存在的会直接报错退出），
  // 所以第一次不带它，从 --json 的 session 事件里捞出来存下。
  const sessFile = path.join(home, "session.txt");
  let sid = String(sessionId || "").trim();
  // freshSession=true：强制开新会话，不读 session.txt 里的旧 id。
  // 用于「旧 id 已经不可用（有路径不匹配 / 不存在）」时的兜底重试。
  if (!sid && !freshSession) {
    try { if (fs.existsSync(sessFile)) sid = fs.readFileSync(sessFile, "utf8").trim(); } catch {}
  }

  // 已知不存在的 id 不传，让 DSH 自己新建
  if (sid && badSessionIds.has(sid)) {
    log("[dsh] 跳过不存在的会话 " + sid + "，让它新建");
    sid = "";
  }
  if (freshSession) sid = "";

  const args = [rt.bin, "--profile", "pet", "--json"];
  if (sid) args.push("--session-id", sid);

  // ---------------------------------------------------------------------------
  // 视觉问题硬门禁（2026-12-13 加）
  //
  // 为什么必须在代码里做：
  //   实测反复出现「她明明有 pet_look 却不调，
  //   直接拿记忆/上一轮的旧图编一个答案」——
  //   用户问「我手上有没有拿东西」，她答「拿着手机」，实际是雪碧瓶；
  //   用户盯着摄像头看，指示灯一次都没亮。
  //   persona 写满了「必须先调 pet_look」，工具描述也写了判断标准，全部压不住。
  //
  //   所以改成：代码先判断这句话是不是在问「此刻的样子」，
  //   是的话就在用户消息尾部追加一段系统要求 ——
  //   位置比 persona 更靠近用户输入，权重更高，模型很难绕。
  // ---------------------------------------------------------------------------
  let prompt = text;
  try {
    // 命中任一：问此刻的样子 / 问手上拿着什么 / 问有没有戴穿 / 问环境
    const VISUAL = new RegExp(
      "(看|瞧|瞅|观察|瞄)[^。！？\\n]{0,24}(手|脸|我|屏幕|房间|背后|身上|桌上|样子|什么样|在哪|干嘛|在干什么)|" +
      "我(现在|此刻|这会儿)?[^。！？\\n]{0,8}(在|是|有|穿|拿|戴|坐|站|躺|比|举)|" +
      "有没有(拿|戴|穿|在|带)|" +
      "拿的是?(什么|啥)|" +
      "现在(什么|啥)样"
    );
    if (VISUAL.test(text)) {
      prompt = text +
        "\n\n[系统要求 · 不可跳过] 这句话问的是「此刻的事实」，答案只在画面里。" +
        "你必须先调用 pet_look（或 pet_screenshot）拿到这一秒的图，然后再回答。" +
        "不许用记忆、不许用上下文里之前的图、不许推理。用户会盯着摄像头指示灯 —— " +
        "你没调工具他一眼就知道，你编的答案他也会当场拆穿。";
      log("[dsh] 视觉问题 → 已追加 pet_look 强制要求");
    }
  } catch (e) {
    log("[dsh] 视觉检测失败，按原文发送", String(e && e.message || e));
  }
  // 情绪值（来自主进程 cfg.mood）：贴在用户消息尾部，影响这次说话的语气
  try {
    if (mood) {
      prompt += "\n\n[你现在的状态 · 只影响语气，不要念出这些数字] 心情 " + Math.round(mood.mood) + " · 精力 " + Math.round(mood.energy) + " · 亲密度 " + Math.round(mood.intimacy) + " · 专注 " + Math.round(mood.focus) + " · 信任 " + Math.round(mood.trust) +
        "。心情高=活泼爱聊，低=没精神话少；精力低=懒懒想睡；亲密度/信任高=更亲近撒娇放得开，低=客气拘谨；专注高=认真听，低=走神。";
    }
  } catch (e) {}
  // 弗洛伊德三结构：放最前面（人格卡之前才是滤镜）
  try {
    const fl = dialogueMood(mood, pft, text, recentDialogue);
    if (fl) prompt = "【心里】\n" + fl + "\n\n" + prompt;
  } catch (e) {}
  try { if (stickerBlock) prompt += stickerBlock; } catch (e) {}

  // 他的档案（user-profile.md）+ 自定义人设（chat-persona.txt）+ 让她自己补档案
  try {
    const upt = fs.readFileSync(path.join(home, "..", "user-profile.md"), "utf8").trim();
    if (upt && upt.indexOf("（她叫我什么）") < 0) prompt += "\n\n[他的档案（长期，用来了解他）]\n" + upt;
  } catch (e) {}
  try {
    if (pft) prompt = "# 额外设定（优先级最高）\n" + pft + "\n\n" + prompt;
  } catch (e) {}
  try { if (ragBlock) prompt += ragBlock; } catch (e) {}
  try {
    prompt += "\n\n[系统] 他说了自己的长期信息（称呼、喜好/讨厌、作息、工作/项目、重要的人和宠物、生日/纪念日、身体/心情）时，把新信息写进 " + path.join(home, "..", "user-profile.md") + " 的对应小节（write_file / edit）。只写新信息，别重复。";
  } catch (e) {}
  try { if (fg && fg.title) prompt += "\n\n[他的屏幕] 前台窗口：" + fg.name + " · 「" + fg.title + "」" + (fg.switches10m >= 8 ? "（10 分钟切了 " + fg.switches10m + " 次窗口）" : "") + "（仅供参考，别硬提）"; } catch (e) {}
  args.push(prompt);

  const t0 = Date.now();
  const child = spawn(rt.nodeExe, args, {
    cwd: path.dirname(path.dirname(rt.bin)),
    env: {
      ...process.env,
      DSH_HOME: home,
      DEEPSEEK_API_KEY: apiKey,
      // ⚠ 必须把 vendor/node 放进 PATH 最前面。
      //   cordis.patch.yml 里 MCP server 的启动命令是 `command: node`（裸名，靠 PATH 找），
      //   而桌宠自己是用 vendor/node/node.exe 的**绝对路径**启动的，那个目录从来没进过 PATH。
      //   实测后果：MCP server 起不来（stderr: 'node' 不是内部或外部命令），
      //   pet_look / pet_screenshot / pet_* 全部不可用，她只能退回 pwsh 自己截屏，
      //   摄像头完全拿不到 —— 于是开始拿记忆编。
      PATH: path.dirname(rt.nodeExe) + ";" + (process.env.PATH || process.env.Path || ""),
    },
    windowsHide: true,
  });

  let buf = "";
  let finalText = "";
  let streamed = "";
  let gotSession = "";
  let err = "";
  let settled = false;

  return new Promise((resolve) => {
    // 无进展超时（和总时长超时是两回事）：
    // 实测踩过——她去搜一个挂掉的网站，请求一直不返回，CPU 几乎为 0，
    // 但总时长要等满 15 分钟才报错，用户只能干等着以为死机。
    // 这里改成「90 秒内没有任何 --json 事件」就判定卡住。
    // 事件包括 thinking / text / status —— 只要她还在推进就不会误杀。
    const IDLE_LIMIT_MS = 90 * 1000;
    let lastEventAt = Date.now();

    const cancel = () => done({ok:false, aborted:true, reply:"", ms:Date.now()-t0});
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort",cancel);
      try { clearInterval(idleTimer); } catch {}
      try { child.kill(); } catch {}
      resolve(r);
    };

    const idleTimer = setInterval(() => {
      if (settled) return;
      const idleMs = Date.now() - lastEventAt;
      if (idleMs < IDLE_LIMIT_MS) return;
      log("[dsh] 卡住了", Math.round(idleMs / 1000) + " 秒没有任何进展");
      done({
        ok: false,
        reply: streamed || finalText || "",
        ms: Date.now() - t0,
        sessionId: gotSession || sid,
        retryable: false,
        error: "卡住了 —— " + Math.round(idleMs / 1000) + " 秒没有任何进展（可能是网络请求挂了）。要不要我再试一次？",
      });
    }, 10000);   // 每 10 秒检查一次，开销可忽略

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (settled) return;
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        lastEventAt = Date.now();   // 任何事件都算「有进展」

        if (ev.type === "session" && ev.sessionId) {
          gotSession = String(ev.sessionId);
          if (!persistSession) continue;
          // 第一次拿到就存，之后所有调用都复用它 —— 这就是「记得住昨天」
          try {
            fs.mkdirSync(home, { recursive: true });
            fs.writeFileSync(sessFile, gotSession, "utf8");
          } catch {}
          log("[dsh] 会话", gotSession);
        } else if (ev.type === "text" && typeof ev.text === "string") {
          streamed += ev.text;
          if (typeof onDelta === "function") { try { onDelta(ev.text); } catch {} }
        } else if (ev.type === "status") {
          // 进度事件：turn_start / step_start / step_end / turn_end
          // 这是用户能看见的「她在干什么」的唯一真实来源 —— 不用猜、不用假动画。
          if (typeof onStatus === "function") {
            try { onStatus({ phase: ev.phase, turn: ev.turn, step: ev.step, usage: ev.usage, reason: ev.reason }); } catch {}
          }
        } else if (ev.type === "thinking" && typeof ev.text === "string") {
          if (ev.text && typeof onStatus === "function") {
            try { onStatus({ phase: "thinking", text: ev.text.slice(0, 200) }); } catch {}
          }
        } else if (ev.type === "final" && typeof ev.text === "string") {
          finalText = ev.text;
        } else if (ev.type === "error") {
          err = String(ev.message || ev.text || JSON.stringify(ev)).slice(0, 300);
        }
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => { err += String(d); });

    const timer = setTimeout(() => {
      log("[dsh] 超时", Math.round(timeoutMs / 1000) + "秒");
      done({ ok: false, reply: "", ms: Date.now() - t0, error: "跑了 " + Math.round(timeoutMs / 60000) + " 分钟还没完，先停了" });
    }, timeoutMs);

    child.on("error", (e) => {
      clearTimeout(timer);
      done({ ok: false, reply: "", ms: Date.now() - t0, error: "起不来：" + String((e && e.message) || e).slice(0, 200) });
    });

    signal?.addEventListener("abort", cancel, {once:true});
    if (signal?.aborted) cancel();
    child.on("close", (code) => {
      if (settled) return;
      clearTimeout(timer);
      const ms = Date.now() - t0;
      const reply = (finalText || streamed || "").trim();

      if (code === 0 && reply) {
        log("[dsh] 完成", ms + "ms", reply.length + " 字");
        return done({ ok: true, reply, ms, sessionId: gotSession || sid });
      }

      const lines = String(err).split("\n").map((l) => l.trim()).filter(Boolean);
      const hit = lines.find((l) => /MISSING_CREDENTIAL|INVALID_REQUEST|does not exist|Error:|fatal/i.test(l))
        || lines[lines.length - 1] || "";

      // 内容审查是概率性的（实测同一条 GitHub 搜索，一次被拦一次能过），
      // 所以标成 retryable 交给上层重试，别把 INVALID_REQUEST 原样甩给用户。
      const isRisk = /Content Exists Risk|content_filter|risk/i.test(String(err));

      // 会话和 cwd 绑定：DSH 把 --session-id 指向的会话记在某个目录下，
      // 换了安装位置（比如解压版 → 安装版）就对不上，直接报 "was recorded in ... not ..."。
      // 真实用户会遇到（先在别处跑过再换目录）。这里自动丢掉旧记录、开新会话。
      const isPathMismatch = /was recorded in/i.test(String(err));

      // "session xxx does not exist"：这个 id 从来没建过。
      // 记下来，下次调用不带它，让 DSH 新建一个并写进 session.txt。
      const isSessionMissing = /does not exist/i.test(String(err));

      // "session xxx is already owned by an active write handle"：
      // 这个 id 被别的进程占着写句柄 —— 典型场景是上一次的 DSH 子进程没退干净
      // （崩溃、被强杀、或者用户开了两个桌宠），session.txt 里那个 id 就锁住了。
      // 处理方式和「不存在」一样：丢掉它，让 DSH 开新的。
      const isSessionLocked = /already owned by an active write handle/i.test(String(err));

      if (persistSession && (isSessionMissing || isSessionLocked) && sid) {
        badSessionIds.add(sid);
        log(isSessionLocked ? "[dsh] 会话被占用，丢掉换新的" : "[dsh] 记下不存在的会话", sid);
        // 只有这个 id 就是 session.txt 里记的那个，才清空（不然预热/别的 sid 会把主会话抹掉）
        try { if (String(fs.readFileSync(sessFile, "utf8") || "").trim() === String(sid)) fs.writeFileSync(sessFile, "", "utf8"); } catch {}
      }

      log("[dsh] 失败", "exit=" + code,
        isRisk ? "(内容审查，可重试)"
          : isPathMismatch ? "(会话路径不匹配)"
          : isSessionLocked ? "(会话被占用)"
          : isSessionMissing ? "(会话不存在)"
          : "",
        hit.slice(0, 140));

      done({
        ok: false,
        reply,
        ms,
        sessionId: gotSession || sid,
        retryable: isRisk || isPathMismatch || isSessionMissing || isSessionLocked,
        pathMismatch: isPathMismatch || isSessionMissing || isSessionLocked,
        error: isRisk
          ? "服务端这次拦了这条请求（内容审查是随机的），再试一次"
          : isPathMismatch
            ? "换了安装位置，旧会话对不上，正在开新的"
            : isSessionLocked
              ? "上一个会话没退干净，已经丢掉它开了新的，再试一次"
              : (hit.replace(/^dsh:\s*/, "").slice(0, 300) || ("退出码 " + code)),
      });
    });
  });
}
