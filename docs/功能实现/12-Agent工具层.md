# Agent 工具层

本MD由小虾仁出品
免费共享任何人皆可转载

> 适用版本 0.4.5 · 2026-11-29（Agent 攻坚后大改）
> 这是 0.4.5 的核心新增，代码在 `electron/ipc/ai.mjs`。

---

### 12.1 为什么要有这一层

0.4.3 之前，所有「动作」都是预设枚举：`open_url` / `open_app` / `click` / `create_file`。
用户说「把桌面截图存到文档里」，**这个不在枚举里，只能回一句「我不会」。**

0.4.5 换成「规划循环」：模型自己决定下一步用什么工具，执行完看结果，再决定下一步。

### 12.2 协议

**不用 OpenAI function calling 的原因**：`llm.mjs` 是纯 SSE 流式，动它要改核心链路。
「文本协议 + 外部循环」效果一样，而且每一步都留日志、可中断、可审计。

模型每次返回一个 JSON：

```json
{"tool":"shell","args":{"cmd":"Get-PSDrive C"},"why":"看看C盘还剩多少"}
```

`why` 字段是必须的 —— 一句话中文说明「为什么做这一步」，会写进 `agent-full.log`。

### 12.3 三个层级

| 层级 | 上限 | 说明 |
|---|---|---|
| 步（step） | 每轮 60 步 | 单次「想 → 做 → 看结果」 |
| 轮（round） | 最多 20 轮 | 一轮步数用完自动续，把「还没完」告诉模型 |
| 总（total） | 1200 步 | 防跑飞 |

**自动续轮的消息**：

```
你这一轮的步数用完了，但任务还没完。接着做 —— 别重复已经做过的步骤，
直接从上次卡住的地方继续。做完了返回 done。
```

### 12.4 工具实现细节

#### shell

```js
const wrapped = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; " + cmd;
exec(wrapped, {
  timeout: 120000,
  maxBuffer: 16 * 1024 * 1024,
  windowsHide: true,
  shell: "powershell.exe",
}, (err, stdout, stderr) => { ... });
```

**编码那行不能省**：PowerShell 在中文 Windows 下按 GBK 输出，Node 按 UTF-8 解会全是乱码。

#### click

三步闭环：

1. **二分定位** —— 每层二选一（左/右、上/下），6 层从 1707px 收敛到 27px，子区域外扩 12% 避免目标压在分割线上
2. **先试快捷键** —— 播放/暂停 → 空格，下一首 → Ctrl+→，认不出才走视觉
3. **划过去 + 瞄准 + 点** —— 弧线滑行 700~1500ms，停 350ms 再点

#### type / key

- `type`：`VkKeyScanW` + `keybd_event`，每字 62~100ms 抖动，**只支持 ASCII**
- `key`：ENTER 单独处理 —— 按两次、每次按住 90ms、中间停 120ms

**为什么 ENTER 要按两次**：`keybd_event` 按住太短（24ms）会被 Windows 消息循环吞掉；
另外浏览器地址栏第一次回车可能只是「确认自动补全」而不是「跳转」。

### 12.5 智能守卫

固定步数只是兜底，真正的刹车是三条：

| 条件 | 阈值 | 触发后 |
|---|---|---|
| 同一动作重复 | 同一个工具 + 相同参数**连续 3 次** | 「估计卡住了，我先停」 |
| 连续失败 | **连续 5 步**工具都返回失败 | 「越弄越乱，我先停」 |
| 总时长 | **15 分钟** | 「超时收工」 |

**为什么需要**：实测碰到过 `Get-ChildItem C:\ -Recurse` 超时后模型反复重试同一条命令。
有了守卫，第 3 次就会自己停。

### 12.6 停止口令

```js
let stopFlag = false;
// 每步之前检查
if (stopFlag) {
  stopFlag = false;
  return { ok: true, reply: "行，停了。要做的时候再喊我。", stopped: true };
}
```

意图识别把「停 / 别做了 / 不用了 / 够了 / 停下 / 取消」映射成 `action: "stop"`。

### 12.7 任务轨迹的三种去向

1. **`action.log`** —— 速览，每步工具名 + 结果摘要（截断 200 字）
2. **`agent-full.log`** —— 完整，模型原始 JSON + 完整命令 + 完整输出（不截断）
3. **SQLite `messages` 表** —— 一句摘要，供下一轮 `buildContext` 使用

第三处是「继续」能用的关键 —— `buildContext` 只读 SQLite，不读 md 文件。

### 12.8 实测数据

| 任务 | 步数 | 耗时 |
|---|---|---|
| 查 C 盘空间 | 2 步 | 1.1 秒 |
| 查内存占用前三 | 2 步 | 1.2 秒 |
| 找桌面最大的三个文件 | 5 步 | 20 秒 |
| 打开汽水音乐并播放 | 28 步 | 约 90 秒（未成功） |

最后那个失败是因为视觉定位精度不够 —— 播放按钮只有 56px，误差 150px。
**这类操作用快捷键（空格）比视觉可靠。**


---

### 12.9 十条硬规则（2026-11-29 全量重写）

**这一节是 Agent 行为的总纲。每条都对应一次真实事故。**

| # | 规则 | 事故来源 |
|---|---|---|
| 1 | 一句话能办完就直接用工具，办不完分步 | 基础 |
| 2 | 每次只返回一个 JSON，做完返回 done | 基础 |
| 3 | 路径用绝对路径 | 基础 |
| 4 | 不确定先 list_dir 或 screenshot | 基础 |
| **4b** | **判断窗口在不在要看 screenshot，不看 MainWindowTitle** | 汽水音乐主窗口标题为空，她误判「没开」，白跑 43 步 |
| 5 | 不用交互式程序 | 基础 |
| 6 | 完全权限，该用就用 | 定位 |
| 7 | 删东西前先想，能回收站就别直接删 | 安全 |
| **8** | **光启动程序不算完成，必须真的操作界面** | 只 open_app 就 done |
| 9 | 播放/暂停这类有热键的用 click（内部先试热键） | 视觉不可靠 |
| 10 | done 的 reply 用平时语气，一两句 | 体验 |
| 11 | 每步带 why 字段 | 可观测 |
| **12** | **禁止用 shell 代替界面操作** | 打开计算器后用 shell 算 |
| **13** | **同一操作失败 2 次必须换方法** | 点「不保存」两次都没中 |
| **14** | **自我扩展：http_get 找资料 / 自己写插件** | 遇到不会的直接说做不到 |
| **15** | **禁止读含 API Key 的文件** | 读 plugin-config.json 泄漏 Key |

### 12.10 http_get 工具（2026-11-29 新增）

```js
{"tool":"http_get","args":{"url":"https://api.github.com/search/repositories?q=live2d"}}
```

**实现要点：**

- 25 秒超时（AbortController）
- 最多返回 6000 字（再长会挤爆上下文）
- 自动跟随重定向
- User-Agent 伪装成浏览器
- 失败时区分「超时」和「其他错误」

**实测：** 抓 GitHub API 返回 55768 字 JSON，她自己在下一步用 shell + `Invoke-RestMethod` 解析出了 star 数。

### 12.11 坐标直出（2026-11-29 新增，替代二分做主路径）

**原来的二分定位：**

```
第 1 层：全屏 → 问「左半还是右半」
第 2 层：半屏 → 再问
...6 层收敛到 27px
```

**问题：** 每层都要一次 API 调用，第 1 层判错后面全偏。实测 5/5 全挂。

**新主路径：**

```js
const direct = await onceJson(s, "你是屏幕定位助手。看图，给出目标的像素坐标。", [
  { type: "text", text: "完整屏幕截图，原始尺寸 1707x1067。目标：「" + target + "」\n" +
      '只返回 JSON：{"found":true或false,"x":数字,"y":数字,"what":"..."}' },
  { type: "image_url", ... },
]);
```

**一次调用，直接给坐标。二分降级为兜底。**

**实测：** 844,838 一枪命中汽水音乐播放按钮。

**原理差异：** 「给坐标」是回归，「选左半右半」是分类。`deepseek-flash` 在回归上比分类稳。

### 12.12 密钥过滤（2026-11-29 新增）

**`runTool` 拆成两层：**

```js
async function runTool(call, s, log) {
  return sanitizeOutput(await runToolRaw(call, s, log));
}
```

**`sanitizeOutput` 过滤四类：**

| 模式 | 例子 |
|---|---|
| `sk-*` | DeepSeek / OpenAI / Anthropic |
| `Bearer *` | JWT token |
| `"apiKey":"*"` | JSON 配置 |
| `xoxb- / ghp_ / AKIA` | Slack / GitHub / AWS |

**为什么必须有这一层：** prompt 规则 15 只是「劝」，实际发生过她 `Get-Content plugin-config.json` 把 Key 明文读进 `action.log` 的事。代码层兜底比 prompt 可靠。

### 12.13 串行队列（2026-11-29 新增）

**位置：`electron/tts.mjs`**

```js
let ttsQueue = Promise.resolve();
function synthesize(text) {
  const run = () => synthesizeRaw(text);
  const next = ttsQueue.then(run, run);
  ttsQueue = next.then(() => {}, () => {});
  return next;
}
```

**原因：** `api_v2.py` 内部用单个全局 `vc` 对象，两个 `/tts` 请求同时打进去会互相污染。

**注意：** 实测发现 400 的真因不是并发，是「发过去的 text 是空」。队列保留（无害），但真因待查。
