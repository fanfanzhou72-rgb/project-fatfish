// DSH 联动桥：监听 127.0.0.1:9477，把 DSH 的 Agent 事件翻译成桌宠的表情 / 装扮 / 手势。
//
// 发送端是 ~/.dsh/plugins/dafeiyu-bridge/index.js。
// 一个事件可以触发多步动作（带延时），走完后统一清理。
import http from "node:http";
import fs from "node:fs";

const EMOTIONS = new Set([
  "＞＜", "爱心眼", "黑脸", "加载", "脸红", "流泪", "流冷汗", "前倾", "圈圈眼", "屑屑眼",
  "竖食指开", "竖食指关",
]);
const PROPS = new Set(["黑框眼镜", "单片眼镜", "兔牙", "钢盆", "胸口衣服", "裙子切换", "脱鞋", "尾巴开关"]);
const GESTURES = new Set(["default", "raise", "finger", "weed"]);

// 事件 → 多步脚本
// at: 相对事件时刻的延时（ms）
// 最后统一走 cleanup：清表情、卸装扮、手势回 default
// 每个事件 3 句台词，随机挑一句。共 24 句。
const LINES = {
  // 用户发消息
  prompt: [
    "你说吧，我在这儿听着呢，手头的事先放下，你慢慢讲。",
    "嗯？你这语气不太对，是不是又遇到什么麻烦了，说来听听。",
    "来了来了，别急，我这不是在吗，什么事把你急成这样。",
  ],
  // DSH 工作中（run / read / think / progress / tool-fail / tool-ok / search / yawn 全部走这里）
  work: [
    "还在弄呢，这个确实有点花时间，你别急，我心里有数。",
    "稍等一下，正在跑，我眼睛都没眨，一有结果马上喊你。",
    "快了快了，就差最后一点，你再给我几分钟，别催我。",
  ],
  // 结束任务
  done: [
    "这一轮弄完了，你看看行不行，不行的话我再从头捋一遍。",
    "好了，该做的都做完了，剩下的就看你怎么打算了。",
    "搞定，我这边收工了，你要是还有别的活，随时叫我。",
  ],
};

const SCRIPT = {
  // ① 用户发消息：抬手打招呼 + 加载表情，保持到 done 到来
  prompt: {
    steps: [
      { at: 0, cmd: { kind: "gesture", key: "weed" } },
      { at: 0, cmd: { kind: "emotion", name: "加载" } },
    ],
    hold: 0,
    persistent: true,
  },

  // ② DSH 工作中：只竖手指（专注），不设表情
  // 原来这里是「竖手指 + 前倾」，但前倾写的是 LeanInput=-30，身体整个往前压，
  // 而 work 事件每几秒就来一次（restoreTimer 一直被重置），结果就是一直歪着不回来。
  // 现在不设表情：prompt 阶段戴上的「加载」会一直保留到 done，视觉上更稳。
  work: {
    steps: [
      { at: 0, cmd: { kind: "gesture", key: "finger" } },
    ],
    hold: 0,
    persistent: true,
    keepProp: true,
  },

  // ③ 结束任务：眯眼笑 + 抬手
  done: {
    steps: [
      { at: 0, cmd: { kind: "gesture", key: "weed" } },
      { at: 0, cmd: { kind: "emotion", name: "＞＜" } },
    ],
    hold: 2500,
  },
};

// 8 种 DSH 事件 → 3 个动作。work 组覆盖所有「干活中」的状态
const KIND_MAP = {
  prompt: "prompt",
  done: "done",
  run: "work", read: "work", search: "work", think: "work",
  progress: "work", "tool-fail": "work", "tool-ok": "work", yawn: "work",
};

// 随机动作池：纯表情 + 偶尔带手势
// DSH 空闲时的随机表情：去掉「圈圈眼」（转圈，像在加载）和「屑屑眼」（半眯嫌弃）。
// 这两个会在蹭手时把「脸红/＞＜」顶掉，看起来像是摸头摸出了圈圈眼。
const IDLE_EMO = ["＞＜", "脸红", "爱心眼", "流冷汗"];
const IDLE_GESTURE = ["raise", "finger", "weed"];

/**
 * @param {object} deps
 * @param {(cmd: object) => boolean} deps.sendCommand
 * @param {(msg: string) => void} deps.log
 * @param {() => boolean} deps.isVisible
 */
export function startBridge(deps) {
  const { sendCommand, log, isVisible = () => true, setWorkMode = null } = deps;

  let server = null;
  let timers = [];
  let idleTimer = null;
  let lastEventAt = 0;
  let activeProp = null;   // 当前戴着的装扮（事件结束要卸）

  // ---- 不依赖插件的兜底：轮询 DSH 的轮次文件 ----
  // 插件要重启 DSH 才加载，但 DSH 一直在写 ~/.dsh/.dshw-turn.json。
  // 盯住它的 mtime：变了说明有新动作，停住 1.2 秒说明这轮说完了。
  // 轮询 500ms 一次 —— 文件很小（50 字节），读一次不到 0.1ms，开销可以忽略。
  // 这样即使插件没加载，桌宠也能感知到「用户发话了」和「这轮结束」。
  let turnFile = null;
  let turnTimer = null;
  let lastTurnMtime = 0;
  let turnActive = false;
  let lastTurnAt = 0;
  // 插件是否已经在报事件（收到过任何一次非文件来源的事件）。
  // 一旦插件在报，就彻底关掉文件轮询 —— 否则每两次工具调用之间隔 1.2 秒以上，
  // 轮询就会误判「这轮结束了」发 done，工作模式跟着反复开关，窗口在右下角和原位之间跳。
  let httpSeen = false;
  // prompt 最小保持时间：文件轮询只能看到「文件静了 1.2 秒」，
  // 但那时候我才刚开始干活，离真正结束还早。
  // 在这段时间内忽略 done，免得刚戴上的眼镜 1 秒就被摘掉。
  let promptStartedAt = 0;
  const PROMPT_MIN_MS = 2000;   // 2 秒够了：文件轮询 500ms + done 静默 1.2s，再久用户会觉得反应慢

  const findTurnFile = () => {
    const home = process.env.USERPROFILE || process.env.HOME || "";
    const cand = [
      home + "\\.dsh\\.dshw-turn.json",
      home + "/.dsh/.dshw-turn.json",
      "C:\\Users\\AL\\.dsh\\.dshw-turn.json",
    ];
    for (const c of cand) {
      try { if (fs.existsSync(c)) return c; } catch {}
    }
    return null;
  };

  const pollTurn = () => {
    if (!turnFile) {
      turnFile = findTurnFile();
      if (!turnFile) {
        log("[bridge] 找不到 .dshw-turn.json，文件兜底关闭（只靠插件）");
        return;
      }
      log("[bridge] 轮询 DSH 轮次文件：" + turnFile);
    }

    try {
      const st = fs.statSync(turnFile);
      const m = st.mtimeMs;
      if (lastTurnMtime === 0) { lastTurnMtime = m; return; }

      if (m !== lastTurnMtime) {
        lastTurnMtime = m;
        lastTurnAt = Date.now();
        if (!turnActive) {
          turnActive = true;
          if (!httpSeen) {
            log("[bridge] [文件] DSH 有新动作 → prompt");
            handleEvent({ kind: "prompt", _from: "file" });
          }
        }
      } else if (turnActive && Date.now() - lastTurnAt > 1200) {
        // 距 prompt 还不满 PROMPT_MIN_MS 就先不算结束
        if (Date.now() - promptStartedAt < PROMPT_MIN_MS) {
          return;
        }
        turnActive = false;
        if (httpSeen) {
          // 插件在正常工作，文件轮询只用来跟踪 mtime，不再发事件
          turnActive = false;
          return;
        }
        log("[bridge] [文件] DSH 静了 1.2 秒 → done");
        handleEvent({ kind: "done", _from: "file" });
      }
    } catch {}
  };

  const clearTimers = () => {
    for (const t of timers) clearTimeout(t);
    timers = [];
  };

  // keepProp = true 时保留装扮（供 prompt 这种跨事件的持久状态用）
  // opts.skipVisual：只卸装扮，不重置表情和手势。
  // runScript 用这个 —— 它马上要塞新的表情/手势，先清空会让手势反复播进出场，
  // 表现就是 work 事件密集时手一直抖（默认手→竖手指→默认手→竖手指…）。
  const cleanup = (keepProp, opts) => {
    clearTimers();
    if (!opts || !opts.skipVisual) {
      try { sendCommand({ kind: "emotion", name: "" }); } catch {}
      try { sendCommand({ kind: "gesture", key: "default" }); } catch {}
    }

    if (!keepProp && activeProp) {
      const p = activeProp;
      try { sendCommand({ kind: "prop", name: p, on: false }); } catch {}
      activeProp = null;
      log("[bridge] 卸下装扮 " + p);
    }
  };

  // ---- 随机动作：空闲时自己动一下 ----
  const IDLE_MIN = 45_000;
  const IDLE_MAX = 95_000;

  const scheduleIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    const wait = IDLE_MIN + Math.random() * (IDLE_MAX - IDLE_MIN);
    idleTimer = setTimeout(() => {
      try {
        if (Date.now() - lastEventAt > 20_000) {
          const emo = IDLE_EMO[Math.floor(Math.random() * IDLE_EMO.length)];
          sendCommand({ kind: "emotion", name: emo });
          log("[bridge] 随机表情 " + emo);

          if (Math.random() < 0.4) {
            const g = IDLE_GESTURE[Math.floor(Math.random() * IDLE_GESTURE.length)];
            timers.push(setTimeout(() => {
              try { sendCommand({ kind: "gesture", key: g }); } catch {}
              log("[bridge] 随机手势 " + g);
            }, 300));
          }

          // 2 秒后自己收
          timers.push(setTimeout(() => {
            try { sendCommand({ kind: "emotion", name: "" }); } catch {}
            try { sendCommand({ kind: "gesture", key: "default" }); } catch {}
          }, 2200));
        }
      } catch (e) { log("[bridge] 随机动作失败 " + String(e)); }
      scheduleIdle();
    }, wait);
  };

  // 随机挑一句台词
  // ===== 台词去重 =====
  // 每个 kind（prompt / work / done）各记一份最近说过的，选句时排除。
  // 排除条数 = min(poolSize-1, max(1, ceil(poolSize/2)))：
  //   DSH 池子是 3 条 → 排 2 → 剩 1 条 → 严格轮转，三句轮着说不会连着重复。
  const pickHistory = {};

  const pickLine = (name) => {
    const pool = LINES[name];
    if (!Array.isArray(pool) || !pool.length) return null;
    const keep = Math.min(pool.length - 1, Math.max(1, Math.ceil(pool.length / 2)));
    const recent = pickHistory[name] || [];
    let filtered = pool.filter((t) => !recent.includes(t));
    if (!filtered.length) filtered = pool;   // 排空了就退回全部
    const pick = filtered[Math.floor(Math.random() * filtered.length)];
    const h = (pickHistory[name] || []).slice();
    h.push(pick);
    while (h.length > keep) h.shift();
    pickHistory[name] = h;
    return pick;
  };

  // ===== 语音节流 =====
  // playBase64 开头就 stop()，每来一句新的会立刻掐掉上一句。
  // DSH 干活时 work 事件极频繁（每条命令前都有 pet think/run/read），
  // 如果每次都 say，每句刚开口就被下一句打断 —— 表现就是"全部挤到 done 才出声"。
  //
  // 三个动作的规则：
  //   prompt（用户发消息）  强制说，不受间隔限制
  //   work  （思考/干活）   每 60 秒最多说一次 —— 干活可能持续几分钟，
  //                         60 秒一句刚好有存在感又不吵
  //   done  （结束）        强制说，不受间隔限制
  // 动作播完后多久恢复默认（默认手 + 无表情）
  // prompt/work 的 hold 是 0，靠这个兜底；done 用自己的 hold（2500）
  const RESTORE_AFTER_MS = 2500;
  const WORK_SAY_GAP = 60000;                        // work 的最小间隔：60 秒
  const SAY_FORCE = new Set(["prompt", "done"]);     // 这两个强制说

  // ===== done 去重 =====
  // done 有两条来源：插件的 agent/turn-stopping（HTTP）和文件轮询的「静默 1.2 秒」。
  // 两边都会触发，所以每轮结束都说两句 —— 必须去重。
  const DONE_DEDUP_MS = 5000;      // 5 秒内只认一次 done
  let lastDoneAt = 0;
  let doneTimer = null;            // done 延后的独立定时器，不能被 clearTimers 清掉
  let restoreTimer = null;         // 「动作播完多久恢复默认」的独立定时器
  let lastWorkSayAt = 0;                             // 上次 work 说话的时间
  let lastSayAt = 0;                                 // 上次任意说话的时间（诊断用）

  const runScript = (name, script) => {
    // 清掉上一个动作挂着的定时器。
    // done 的 hold=2500 会排一个 cleanup，如果这期间来了新的 work/prompt，
    // 那个 cleanup 到点就会把新一轮的表情和手势清掉 —— 表现是「刚切过去就没了」。
    clearTimers();

    // 不再检查 isVisible()：透明置顶窗口下 win.isVisible() 会返回 false，
    // 但它明明在屏幕上（截图能看到）。加了它反而把命令全拦掉了。

    // keepProp：中间事件（跑命令、读文件）只改表情，不动 prompt 戴上的装扮
    // skipVisual：不重置表情/手势 —— 下一行就要设新的，先清空会让手势反复播进出场
    cleanup(!!script.keepProp, { skipVisual: true });

    // 先说话再动 —— 人也是先出声再抬手的
    // 节流规则：work 每 60 秒最多一次；prompt / done 强制说
    const nowSay = Date.now();
    const forced = SAY_FORCE.has(name);
    let shouldSay = true;
    let skipReason = "";

    if (!forced) {
      // 只有 work 会走到这里
      const gap = nowSay - lastWorkSayAt;
      if (lastWorkSayAt > 0 && gap < WORK_SAY_GAP) {
        shouldSay = false;
        skipReason = "距上次 work 说话 " + Math.round(gap / 1000) + "s < " + WORK_SAY_GAP / 1000 + "s";
      }
    }

    if (!shouldSay) {
      log("[bridge] " + name + " 语音跳过（" + skipReason + "），只做动作");
    } else {
      const line = pickLine(name);
      if (line) {
        lastSayAt = nowSay;
        if (!forced) lastWorkSayAt = nowSay;   // 只有 work 记这个
        try { sendCommand({ kind: "say", text: line }); } catch {}
        log("[bridge] " + name + " 台词：" + line);
      }
    }

    for (const step of script.steps) {
      if (step.cmd.kind === "prop") {
        if (!PROPS.has(step.cmd.name)) { log("[bridge] 未知装扮 " + step.cmd.name); continue; }
        activeProp = step.cmd.name;
      }
      if (step.cmd.kind === "emotion" && !EMOTIONS.has(step.cmd.name)) {
        log("[bridge] 未知表情 " + step.cmd.name);
        continue;
      }
      if (step.cmd.kind === "gesture" && !GESTURES.has(step.cmd.key)) {
        log("[bridge] 未知手势 " + step.cmd.key);
        continue;
      }

      if (step.at === 0) {
        sendCommand(step.cmd);
      } else {
        timers.push(setTimeout(() => {
          try { sendCommand(step.cmd); } catch {}
        }, step.at));
      }
    }

    // 恢复默认：不管哪个动作，静默一段时间后都回到「默认手 + 无表情」。
    // 用独立的 restoreTimer 而不是 timers —— timers 会被下一次 runScript 的
    // clearTimers() 清掉，之前 done 排的 cleanup 就是这样被后面的 work 干掉，
    // 导致表情和手势一直挂着不恢复。
    // 每来一个新动作就重置这个计时器，所以连续事件期间不会乱恢复。
    const holdMs = script.hold > 0 ? script.hold : RESTORE_AFTER_MS;
    if (restoreTimer) clearTimeout(restoreTimer);
    restoreTimer = setTimeout(() => {
      restoreTimer = null;
      try { cleanup(false); } catch {}
    }, holdMs);
  };

  const handleEvent = (body) => {
    const kind = String(body?.kind || "");
    if (!kind) return;
    lastEventAt = Date.now();

    // 非 _from: "file" 的都是插件通过 HTTP 发来的
    if (!body._from) httpSeen = true;

    if (kind === "say") {
      const text = String(body.text || "").slice(0, 200);
      if (text) {
        try { sendCommand({ kind: "bubble-input", text }); } catch {}
        log("[bridge] say: " + text);
      }
      return;
    }

    // 8 种事件归到 3 个动作
    const ev = KIND_MAP[kind];
    const script = ev ? SCRIPT[ev] : null;
    if (!script) { log("[bridge] 未知事件 " + kind); return; }

    if (ev === "prompt") promptStartedAt = Date.now();

    // done 去重：插件和文件轮询会各发一次，5 秒内只认第一个
    if (ev === "done") {
      const now = Date.now();
      if (lastDoneAt > 0 && now - lastDoneAt < DONE_DEDUP_MS) {
        log("[bridge] done 去重（距上次 " + Math.round((now - lastDoneAt) / 100) / 10 + "s < " + DONE_DEDUP_MS / 1000 + "s，来源 " + (body?._from || "http") + "）");
        return;
      }
      lastDoneAt = now;
    }

    // done：如果 prompt 刚开始没多久，压到最小保持时间之后
    // 用独立的 doneTimer 而不是 timers：
    //   ① timers 会被 runScript 的 clearTimers() 清掉，延后的 done 就永远不执行了
    //   ② 延后再进来时要跳过去重，否则会被自己刚设的 lastDoneAt 拦住
    if (ev === "done" && promptStartedAt > 0 && !body._delayed) {
      const waited = Date.now() - promptStartedAt;
      if (waited < PROMPT_MIN_MS) {
        const delay = PROMPT_MIN_MS - waited;
        log("[bridge] done 延后 " + delay + "ms（prompt 最小保持 " + PROMPT_MIN_MS + "ms）");
        if (doneTimer) clearTimeout(doneTimer);
        doneTimer = setTimeout(() => {
          doneTimer = null;
          try { handleEvent({ kind: "done", _delayed: true }); } catch {}
        }, delay);
        // 延后期间不算「说过 done」，把时间戳退回去，避免延后那一下被去重拦
        lastDoneAt = 0;
        return;
      }
    }

    const desc = script.steps.map((s) =>
      s.cmd.kind === "prop" ? "[" + s.cmd.name + "]"
      : s.cmd.kind === "gesture" ? "{" + s.cmd.key + "}"
      : s.cmd.name
    ).join(" ");
    log("[bridge] " + kind + " → " + ev + " " + desc + " | 台词池 " + (LINES[ev] || []).length + " 句");

    // ===== 工作模式切换 =====
    // prompt / work → 进入（窗口挪到右下角 + 模型放大下沉，露出上半身）
    // done → 不动窗口，就待在右下角（用户明确要求「收工不回到原位」）
    //        幂等：已经在工作模式里再调一次只是空操作
    if (typeof setWorkMode === "function" && ev !== "done") {
      try { setWorkMode(true); } catch {}
    }

    // done 走完就清空，避免下一轮开始时 promptStartedAt 还是旧值
    if (ev === "done") promptStartedAt = 0;

    runScript(ev, script);
  };

  const start = () => {
    if (server) return;
    server = http.createServer((req, res) => {
      if (req.method !== "POST" || !req.url?.startsWith("/event")) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }

      let raw = "";
      let tooBig = false;
      req.on("data", (c) => {
        raw += c;
        if (raw.length > 8192) { tooBig = true; req.destroy(); }
      });
      req.on("end", () => {
        if (tooBig) return;
        try {
          const body = raw ? JSON.parse(raw) : {};
          handleEvent(body);
          res.writeHead(204);
          res.end();
        } catch (e) {
          log("[bridge] 请求体解析失败：" + String(e) + " · 原文前 80 字：" + raw.slice(0, 80));
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("bad json");
        }
      });
      req.on("error", () => {});
    });

    server.on("error", (e) => {
      const code = String(e && e.code || "");
      const hint = code === "EADDRINUSE"
        ? "端口被另一个桌宠实例占着，先彻底退出旧进程"
        : "联动功能不可用，但桌宠其他功能正常";
      log("[bridge] ✗ 监听 9477 失败：[" + code + "] " + String(e && e.message || e));
      log("[bridge] 排查建议：" + hint);
      server = null;
    });

    server.listen(9477, "127.0.0.1", () => {
      log("[bridge] DSH 联动就绪 · http://127.0.0.1:9477/event");
      for (const [k, v] of Object.entries(SCRIPT)) {
        const desc = v.steps.map((s) =>
          s.cmd.kind === "prop" ? "[" + s.cmd.name + "]"
          : s.cmd.kind === "gesture" ? "{" + s.cmd.key + "}"
          : s.cmd.name
        ).join(" ");
        log("[bridge]   " + k.padEnd(10) + desc);
      }
      log("[bridge] 随机动作：空闲 45~95 秒一次，有 DSH 活动时不打扰");
    });

    scheduleIdle();

    // 文件兜底：2 秒一次，很轻
    turnFile = findTurnFile();
    if (turnFile) {
      log("[bridge] 轮询 DSH 轮次文件：" + turnFile);
      try { lastTurnMtime = fs.statSync(turnFile).mtimeMs; } catch {}
      turnTimer = setInterval(pollTurn, 500);
    } else {
      log("[bridge] 没找到 .dshw-turn.json，文件兜底不可用");
    }
  };

  const stop = () => {
    clearTimers();
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (doneTimer) { clearTimeout(doneTimer); doneTimer = null; }
    if (restoreTimer) { clearTimeout(restoreTimer); restoreTimer = null; }
    if (turnTimer) { clearInterval(turnTimer); turnTimer = null; }
    try { server?.close(); } catch {}
    server = null;
  };

  return { start, stop, handleEvent };
}
