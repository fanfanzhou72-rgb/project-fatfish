# DSH 联动

本MD由小虾仁出品
免费共享任何人皆可转载

> 摘自 `功能实现详解.md` · 适用版本 0.4.5 · 2026-11-28

---


### 4.1 整体架构

```
DSH 每做一个动作
  → C:/Users/AL/.dsh/bin/pet <kind>
  → HTTP POST 127.0.0.1:9477/event
  → bridge.mjs 的 handleEvent
  → KIND_MAP[kind] 映射到 3 个动作之一
  → runScript()：cleanup → say 台词 → 按 at 时间发 steps
  → 渲染进程 handleCommand()
```

### 4.2 三事件映射

```js
const KIND_MAP = {
  prompt: "prompt",
  done: "done",
  run: "work", read: "work", search: "work", think: "work",
  progress: "work", "tool-fail": "work", "tool-ok": "work", yawn: "work",
};

// handleEvent 里
const ev = KIND_MAP[kind];
const script = ev ? SCRIPT[ev] : null;
if (!script) { log("[bridge] 未知事件 " + kind); return; }
runScript(ev, script);
```

**为什么合并**：8 个事件 × 平均 2.5 条 steps = 20 条 IPC，加 cleanup 和 say 共 23 条，每条 20~40ms → 500~900ms 才看到动作。

现在：3 事件 × 2 条 = 6 条，实际一次 prompt 5 条 → **265ms**。

### 4.3 脚本结构

```js
const SCRIPT = {
  prompt: {
    steps: [
      { at: 0, cmd: { kind: "gesture", key: "weed" } },
      { at: 0, cmd: { kind: "emotion", name: "加载" } },
    ],
    hold: 0,
    persistent: true,      // 不自动收，等 done
  },
  work: {
    steps: [
      { at: 0, cmd: { kind: "gesture", key: "finger" } },
      { at: 0, cmd: { kind: "emotion", name: "圈圈眼" } },
    ],
    hold: 0,
    persistent: true,
    keepProp: true,        // 保留上一轮留下的装扮
  },
  done: {
    steps: [
      { at: 0, cmd: { kind: "gesture", key: "weed" } },
      { at: 0, cmd: { kind: "emotion", name: "＞＜" } },
    ],
    hold: 2500,            // 2.5 秒后自动 cleanup
  },
};
```

**`at` 是相对开始的毫秒偏移**，用 `setTimeout` 排；`hold` 是整段播完后保持多久再 cleanup。

### 4.4 轮询兜底

```js
const findTurnFile = () => {
  const cands = [
    home + "\\.dsh\\.dshw-turn.json",     // ← 真实位置
    home + "/.dsh/.dshw-turn.json",
    "C:\\Users\\AL\\.dsh\\.dshw-turn.json",
  ];
  for (const c of cands) if (fs.existsSync(c)) return c;
  return null;
};

const PROMPT_MIN_MS = 2000;   // 原来 6000，done 要等 6 秒

const pollTurn = () => {
  const st = fs.statSync(turnFile);
  // 1.2 秒没写 = 这一轮结束
  if (now - lastTurnAt > 1200) {
    // 但发过 prompt 的话，至少要等 PROMPT_MIN_MS
    if (now - promptStartedAt < PROMPT_MIN_MS) return;
    handleEvent({ kind: "done", _from: "file" });
  }
};
setInterval(pollTurn, 500);
```

**注意路径**：`C:\\Users\\AL\\.dsh\\.dshw-turn.json`，**不是** `%APPDATA%\大肥鱼桌宠\`。调试时写错位置会以为 bridge 坏了。

### 4.5 时间线

```
第 0.0s  发 prompt
第 0.5s  动作已开始播（5 条命令发完）
第 1.0s  turn 文件写入（DSH 这轮结束）
第 3.5s  done 触发（1.0 + 1.2 静默 + 0.5 轮询 ≈ 3.5）
```

### 4.6 清理逻辑

```js
const cleanup = (keepProp) => {
  try { sendCommand({ kind: "emotion", name: "" }); } catch {}   // 清表情
  try { sendCommand({ kind: "gesture", key: "default" }); } catch {}  // 手势归位
  if (!keepProp) { for (const p of propList) sendCommand({ kind: "prop", name: p, on: false }); }
};
```

**这 2 条命令是 `prompt` 里的额外开销**，如果还想更快，可以判断「当前已经是默认状态」就跳过。

---


---

## 2026-11-26 修订

### 三个动作（当前实现）

| 动作 | 手势 | 表情 | hold |
|---|---|---|---|
| `prompt` | 狗尾草 | 加载 | 0（保持到 done） |
| `work` | 竖手指 | **不设** | 0（保持到 done） |
| `done` | 狗尾草 | ＞＜ | 2500ms |

**`work` 去掉了「前倾」**：`LeanInput = -30` 接着 physics3.json 里 30 多个输出，而 work 事件每几秒来一次（每次工具调用都触发），`restoreTimer` 一直被重置 → 身体一直往前压不回来。

现在 work 不设表情，prompt 阶段的「加载」会一直保留到 done。

### 恢复机制

```js
const RESTORE_AFTER_MS = 2500;
const holdMs = script.hold > 0 ? script.hold : RESTORE_AFTER_MS;
if (restoreTimer) clearTimeout(restoreTimer);
restoreTimer = setTimeout(() => {
  restoreTimer = null;
  cleanup(false);      // 真的清表情 + 回默认手
}, holdMs);
```

**关键**：`restoreTimer` 是**独立变量**，不在 `timers` 数组里。否则会被下一次 `runScript` 的 `clearTimers()` 干掉。

### 工作模式

纯窗口移动 —— 窗口尺寸和模型缩放都不变，只是往下移，用屏幕下边框遮住腿。

```js
y = wa.y + wa.height - Math.round(h * reveal / 100) - 16;
// reveal 默认 67，即露出上 67%
```

`done` 不做任何窗口变化（用户明确要求「收工不回到原位」）。

### 节流与去重

- `WORK_SAY_GAP = 60000`：work 状态 60 秒才说一句
- `DONE_DEDUP_MS = 5000`：done 5 秒内不重复
- `httpSeen`：插件一旦通过 HTTP 报过事件，文件轮询就不再发 prompt/done（避免误触发）
