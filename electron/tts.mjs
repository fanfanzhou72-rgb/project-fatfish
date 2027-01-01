// TTS · 本地 GPT-SoVITS 接入
// 设计要点：
//   1. 服务是外部进程（D:\GPT-SoVITS 那套），我们不负责训练，只负责「调 + 兜底」
//   2. 首次调用才连，连不上就明确报错，不阻塞界面
//   3. 合成结果按文本缓存（同一句话重复说不重复推理）
//   4. 参考音频与 prompt 存 cfg，便于以后换成用户自己的音色
import fs from "node:fs";
import path from "node:path";

const DEFAULTS = {
  enabled: true,    // 默认开：28 条台词是预生成音频，不需要后端也能播
  endpoint: "http://127.0.0.1:9880",
  // 已验证可用的参数（官方预训练音色 + hn_02 参考）
  // 内置音色样本：首次启动由 ensureVoiceSample() 释放到 userData/voice/hn_02.wav
  // 用户可以在「语音 → 选择参考音频…」里换成自己的
  refAudio: "",
  // 参考文本必须和参考音频的真实内容一致，否则音色会跑偏。
  // 默认留空 —— 每个用户的参考音频不一样，不能让所有人共用一句别人的话。
  // 用户选完参考音频后自己填这一项（「语音 → 参考文本」）。
  promptText: "",
  promptLang: "zh",
  textLang: "zh",
  speed: 1.10,   // 语速快 10%：17 字从 6.2 秒降到 4.4 秒
  timeoutMs: 30000,
  // RVC 变声（可选）：把 GPT-SoVITS 的通用音色转成训练好的音色
  // feiyu.pth 是用户机器上现成的模型，转换约 8s，所以默认关
  rvcEnabled: false,
  rvcEndpoint: "http://127.0.0.1:7866",
  // RVC 音色（不填就用 feiyu）。guanguanV1 是用户试听后选的
  rvcVoice: "guanguanV1.pth",
  rvcIndex: "guanguanV1.index",
  // ===== 播放侧 =====
  volume: 1.0,        // 播放音量 0~2
  mouthGain: 1.0,     // 口型强度 0.2~2（视觉上门张多大）
  speakClick: true,    // 点击默认就把台词念出来  // 点击角色时也念出反应台词
  // 语音引擎（GPT-SoVITS）的安装目录：朋友的路径各不相同，必须能设置
  sovitsDir: "",
  // 清晰度相关：切分方式 + 超采样。关掉超采样会快一倍，但声音发闷
  splitMethod: "cut5",
  superSampling: true,
};

/** 读 WAV 头算时长（秒）。字节数不能用来判失败：正常短句也只有 50KB 左右。 */
/** 16-bit PCM wav 的线性增益版 loudnorm（只缩放音量，不依赖 ffmpeg）—— 对齐手册的 ② / ④ 步 */
function simpleLoudnorm(buf, targetDb, peakDb) {
  try {
    if (buf.length < 44 || buf.readUInt16LE(34) !== 16) return buf;
    let off = 12, dataOff = -1, dataSz = 0;
    while (off + 8 < buf.length) {
      const id = buf.toString("latin1", off, off + 4);
      const sz = buf.readUInt32LE(off + 4);
      if (id === "data") { dataOff = off + 8; dataSz = sz; break; }
      off += 8 + sz + (sz % 2);
    }
    if (dataOff < 0) return buf;
    const n = Math.floor(dataSz / 2);
    let sum = 0, peak = 0;
    for (let i = 0; i < n; i++) { const v = buf.readInt16LE(dataOff + i * 2); sum += v * v; if (Math.abs(v) > peak) peak = Math.abs(v); }
    if (!n || !sum) return buf;
    const rms = Math.sqrt(sum / n);
    const rmsDb = 20 * Math.log10(rms / 32768);
    const peakDbNow = 20 * Math.log10((peak || 1) / 32768);
    let gainDb = targetDb - rmsDb;
    const maxGainDb = peakDb - peakDbNow;
    if (gainDb > maxGainDb) gainDb = maxGainDb;
    const g = Math.pow(10, gainDb / 20);
    const out = Buffer.from(buf);
    for (let i = 0; i < n; i++) {
      let v = Math.round(out.readInt16LE(dataOff + i * 2) * g);
      if (v > 32767) v = 32767; else if (v < -32768) v = -32768;
      out.writeInt16LE(v, dataOff + i * 2);
    }
    return out;
  } catch (e) { return buf; }
}

function wavSeconds(buf) {
  try {
    if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF") return 0;
    if (buf.toString("ascii",8,12) !== "WAVE" || buf.readUInt32LE(4)+8 > buf.length) return 0;
    let pos = 12;
    let sampleRate = 0, channels = 1, bits = 16;
    while (pos + 8 <= buf.length) {
      const id = buf.toString("ascii", pos, pos + 4);
      const size = buf.readUInt32LE(pos + 4);
      if (pos + 8 + size > buf.length) return 0;
      if (id === "fmt ") {
        if (size < 16) return 0;
        channels = buf.readUInt16LE(pos + 10);
        sampleRate = buf.readUInt32LE(pos + 12);
        bits = buf.readUInt16LE(pos + 22);
      } else if (id === "data") {
        const bytesPerSec = sampleRate * channels * (bits / 8);
        return bytesPerSec > 0 ? size / bytesPerSec : 0;
      }
      pos += 8 + size + (size % 2);
    }
    return 0;
  } catch { return 0; }
}

const norm = (raw) => {
  const r = raw && typeof raw === "object" ? raw : {};
  const clamp = (v, lo, hi, dflt) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
};

const numOr = (v, d, a, b) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : d;
  };
  return {
    enabled: r.enabled === undefined ? DEFAULTS.enabled : !!r.enabled,
    endpoint: typeof r.endpoint === "string" && r.endpoint ? r.endpoint.replace(/\/+$/, "") : DEFAULTS.endpoint,
    refAudio: typeof r.refAudio === "string" && r.refAudio ? r.refAudio : DEFAULTS.refAudio,
    promptText: typeof r.promptText === "string" ? r.promptText : DEFAULTS.promptText,
    promptLang: typeof r.promptLang === "string" ? r.promptLang : DEFAULTS.promptLang,
    textLang: typeof r.textLang === "string" ? r.textLang : DEFAULTS.textLang,
    speed: numOr(r.speed, DEFAULTS.speed, 0.5, 2),
    timeoutMs: numOr(r.timeoutMs, DEFAULTS.timeoutMs, 3000, 120000),
    rvcEnabled: r.rvcEnabled === undefined ? DEFAULTS.rvcEnabled : !!r.rvcEnabled,
    rvcEndpoint: typeof r.rvcEndpoint === "string" && r.rvcEndpoint ? r.rvcEndpoint.replace(/\/+$/, "") : DEFAULTS.rvcEndpoint,
    rvcVoice: typeof r.rvcVoice === "string" && r.rvcVoice ? r.rvcVoice : DEFAULTS.rvcVoice,
    rvcIndex: typeof r.rvcIndex === "string" ? r.rvcIndex : DEFAULTS.rvcIndex,
    volume: clamp(r.volume, 0, 2, DEFAULTS.volume),
    mouthGain: clamp(r.mouthGain, 0.2, 2, DEFAULTS.mouthGain),
    speakClick: r.speakClick === undefined ? DEFAULTS.speakClick : !!r.speakClick,
    sovitsDir: typeof r.sovitsDir === "string" ? r.sovitsDir : DEFAULTS.sovitsDir,
    splitMethod: typeof r.splitMethod === "string" && r.splitMethod ? r.splitMethod : DEFAULTS.splitMethod,
    superSampling: r.superSampling === undefined ? DEFAULTS.superSampling : !!r.superSampling,
  };
};

export function createTts({ getConfig, setConfig, log }) {
  const cache = new Map();          // text -> Buffer
  let lastError = "";
  let lastMs = 0;

  const cfg = () => norm(getConfig && getConfig());

  // ---- RVC 自动拉起：TTS 必须和 RVC 一起用（直出音质差，宁可不响也不出直出）----
  let rvcSpawning = false;
  async function rvcHealth() {
    try {
      const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 2000);
      const r = await fetch(cfg().rvcEndpoint + "/health", { signal: ctl.signal });
      clearTimeout(tm);
      if (!r.ok) return false;
      const txt = await r.text();
      return /"ok"\s*:\s*true/.test(txt);
    } catch (e) { return false; }
  }
  async function ensureRvc(maxWaitMs = 90000) {
    if (await rvcHealth()) return true;
    // 没装 RVC 的机器：立刻返回 false，别空等 90 秒
    try {
      const fsm = await import("node:fs"); const pm = await import("node:path");
      const ex = (p) => { try { return !!p && fsm.existsSync(p); } catch (e) { return false; } };
      const dirs = ["D:\\RVC\\RVC1006Nvidia", "C:\\RVC\\RVC1006Nvidia", "E:\\RVC\\RVC1006Nvidia"];
      let dir = ""; for (const d of dirs) if (ex(pm.join(d, "runtime", "python.exe"))) { dir = d; break; }
      const srvC = [pm.join(process.env.APPDATA || "", "大肥鱼桌宠", "scripts", "rvc-server.py"), "C:\\pf\\electron\\rvc-server.py"];
      let srv = ""; for (const s of srvC) if (ex(s)) { srv = s; break; }
      if (!dir || !srv) { log("没装 RVC（找不到 RVC 目录 / rvc-server.py）→ 不走 RVC"); return false; }
    } catch (e) {}
    if (!rvcSpawning) {
      rvcSpawning = true;
      (async () => {
        try {
          const fsm = await import("node:fs"); const pm = await import("node:path"); const cpm = await import("node:child_process");
          const ex = (p) => { try { return !!p && fsm.existsSync(p); } catch (e) { return false; } };
          const dirs = ["D:\\RVC\\RVC1006Nvidia", "C:\\RVC\\RVC1006Nvidia", "E:\\RVC\\RVC1006Nvidia"];
          let dir = ""; for (const d of dirs) if (ex(pm.join(d, "runtime", "python.exe"))) { dir = d; break; }
          const srvC = [pm.join(process.env.APPDATA || "", "大肥鱼桌宠", "scripts", "rvc-server.py"), "C:\\pf\\electron\\rvc-server.py"];
          let srv = ""; for (const s of srvC) if (ex(s)) { srv = s; break; }
          if (!dir || !srv) { log("RVC 自动启动失败：没找到 RVC 目录或 rvc-server.py"); return; }
          const c = cfg();
          const voice = c.rvcVoice || "guanguanV1.pth"; const index = c.rvcIndex || "guanguanV1.index";
          const port = (String(c.rvcEndpoint).match(/:(\d+)/) || [])[1] || "7866";
          log("RVC 没起来 → 自动启动", dir);
          const ch = cpm.spawn(pm.join(dir, "runtime", "python.exe"), [srv, String(port), voice, index], { cwd: dir, detached: true, stdio: "ignore", windowsHide: true });
          ch.unref();
        } catch (e) { log("RVC 自动启动异常", String(e && e.message || e)); }
        finally { setTimeout(() => { rvcSpawning = false; }, 5000); }
      })();
    }
    const t0 = Date.now();
    while (Date.now() - t0 < maxWaitMs) {
      await new Promise((r) => setTimeout(r, 2000));
      if (await rvcHealth()) { log("RVC 就绪（等了 " + Math.round((Date.now() - t0) / 1000) + "s）"); return true; }
    }
    return false;
  }

  /** 服务是否在跑（几百毫秒内给答案，不卡界面） */
  async function probe() {
    const c = cfg();
    const started = Date.now();
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 2000);
      // /docs 是 FastAPI 自带的，比 / 更可靠
      const r = await fetch(c.endpoint + "/docs", { signal: ctl.signal }).catch(() => null);
      clearTimeout(t);
      const ok = !!r && (r.ok || r.status === 404 || r.status === 405);
      return { ok, ms: Date.now() - started, endpoint: c.endpoint, error: ok ? "" : "服务未响应" };
    } catch (e) {
      return { ok: false, ms: Date.now() - started, endpoint: c.endpoint, error: String(e && e.message || e) };
    }
  }

  /**
   * 合成一句话 → wav Buffer
   * 返回 { ok, wav?, ms, cached, error? }
   */
  async function synthesizeRaw(text) {
    // 参考音频是音色克隆的样本，属于用户自己的东西，不随安装包分发。
    // 没有它就直接给能看懂的错，别让用户对着"fetch failed"猜。
    const refPath = cfg().refAudio;
    if (!refPath || !fs.existsSync(refPath)) {
      return {
        ok: false,
        error: "参考音频不存在：" + (refPath || "(没设置)") + "（右键角色 → 语音 → 选择参考音频… 挑一段 5~10 秒的干净人声 wav）",
        needRef: true,
      };
    }
    const c = cfg();
    const t0 = Date.now();
    // 缓存键必须带上 rvc 开关：否则先用官方音色说过一句，再开 RVC 会直接命中旧缓存
    const key = [c.speed, c.refAudio, c.splitMethod, c.superSampling ? "ss" : "noss",
      c.rvcEnabled ? "rvc:" + c.rvcEndpoint : "raw", text].join("|");
    if (cache.has(key)) {
      return { ok: true, wav: cache.get(key), ms: 0, cached: true };
    }
    if (!text || !text.trim()) return { ok: false, error: "空文本", ms: 0 };

    // 没配参考音频就别发请求 —— 否则新用户每次说话都要白等 30 秒超时。
    // 第一次启动时 refAudio 是空的（内置样本已不再随包分发）。
    if (!c.refAudio) {
      return { ok: false, error: "还没设置参考音频（右键 → 语音 → 选择参考音频）", ms: 0, noRef: true };
    }

    const body = {
      text: String(text).slice(0, 500),
      text_lang: c.textLang,
      ref_audio_path: c.refAudio,
      prompt_text: c.promptText,
      prompt_lang: c.promptLang,
      // cut0（不切分）会把整句压成一条，气口全没 → 听起来"糊"。
      // cut5 = 按标点切，短句之间有自然停顿。实测同一句 3.98s → 5.64s。
      text_split_method: c.splitMethod || "cut5",
      batch_size: 1,
      speed_factor: c.speed,
      // 下面是清晰度相关的采样参数：
      //   super_sampling 打开后高频细节明显更好（代价：慢一倍左右）
      //   top_k / temperature 调小 → 发音更稳、少怪音
      // 手册「当前定稿参数」（docs/语音制作工艺.md 九点五）：top_k 10 / top_p 0.95 / temperature 1.3
      top_k: 10,
      top_p: 0.95,
      temperature: 1.3,
      repetition_penalty: 1.35,
      sample_steps: 32,
      super_sampling: c.superSampling !== false,
      media_type: "wav",
      streaming_mode: false,
    };

    // TTS + RVC 必须一起用：这台机没 RVC / 起不来 → 别再花时间合成了
    if (c.rvcEnabled) {
      const rvcOk = await ensureRvc(90000);
      if (!rvcOk) { lastError = "RVC 不可用（这台机没装或起不来）—— 语音要 TTS+RVC 一起用"; log("合成放弃", lastError); return { ok: false, error: lastError, ms: Date.now() - t0 }; }
    }
    try {
      // 排查空文本：把真正发出去的 text 记下来（长度 + 前 30 字 + 是否全空白）
      log("[tts-out] text", JSON.stringify({
        len: body.text.length,
        head: body.text.slice(0, 30),
        blank: !body.text.trim(),
        ref: String(body.ref_audio_path || "").slice(-20),
        speed: body.speed_factor,
        split: body.text_split_method,
      }));
      const r = await fetch(c.endpoint + "/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(c.timeoutMs),
      });
      if (!r.ok) {
        lastError = "HTTP " + r.status;
        // 400 时把响应体也读出来（FastAPI 的 ValidationError 在里面）
        try {
          const errBody = await r.text();
          log("[tts-out] HTTP " + r.status + " body", errBody.slice(0, 400));
        } catch {}
        return { ok: false, error: lastError, ms: Date.now() - t0 };
      }
      const ab = await r.arrayBuffer();
      let buf = Buffer.from(ab);   // 允许被 RVC 变声结果替换
      // 按时长判断，不看字节数：坏模型返回的是 1 秒空音频，正常短句 0.5~1 秒都合法
      const sec = wavSeconds(buf);
      if (!(sec > 0)) throw Error("语音服务返回无效或不完整的 WAV");
      if (sec < 0.25) {
        lastError = "音频过短（" + sec.toFixed(2) + "s / " + buf.length + "B），可能是音色模型与当前版本不兼容";
        return { ok: false, error: lastError, ms: Date.now() - t0, bytes: buf.length, seconds: sec };
      }
      // 可选：RVC 变声（把通用音色换成训练好的音色）
      if (c.rvcEnabled) {
        // [手册第②步] RVC 前先压到 -20 RMS / 峰值 -3
        buf = simpleLoudnorm(buf, -20, -3);
        // TTS + RVC 必须一起用：RVC 没起来就自动拉起来等它，等不到就报错（不出直出）
        if (!(await ensureRvc(90000))) return { ok: false, error: "RVC 没起来（TTS+RVC 要一起用，不出直出音）", ms: Date.now() - t0 };
        let converted = null;
        try {
          const rr = await fetch(c.rvcEndpoint + "/convert", {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: buf,
            signal: AbortSignal.timeout(60000),
          });
          if (rr.ok) converted = Buffer.from(await rr.arrayBuffer());
          else log("RVC 服务返回", rr.status);
        } catch (e) { log("RVC 变声失败", String(e && e.message || e)); }
        if (!converted || converted.length <= 60000) {
          // 再试一次（刚起来可能还没加载完）
          try {
            const rr2 = await fetch(c.rvcEndpoint + "/convert", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: buf, signal: AbortSignal.timeout(60000) });
            if (rr2.ok) { const b2 = Buffer.from(await rr2.arrayBuffer()); if (b2.length > 60000) converted = b2; }
          } catch (e) {}
        }
        if (!converted || converted.length <= 60000) {
          log("RVC 变声没成功 → 不返回直出");
          return { ok: false, error: "RVC 变声失败（TTS+RVC 要一起用）", ms: Date.now() - t0 };
        }
        log("RVC 变声完成", converted.length + "B");
        if (!wavSeconds(converted)) throw Error("RVC 返回无效 WAV");
        buf = converted;
        // [手册第④步] 终处理：-22 RMS / 峰值 -2
        buf = simpleLoudnorm(buf, -22, -2);
      }
      cache.set(key, buf);
      if (cache.size > 40) cache.delete(cache.keys().next().value);
      lastMs = Date.now() - t0;
      log("合成完成", text.slice(0, 18), buf.length + "B", lastMs + "ms");
      return { ok: true, wav: buf, ms: lastMs, cached: false };
    } catch (e) {
      lastError = String(e && e.message || e);
      if (/abort|timeout/i.test(lastError) || e?.name === "TimeoutError") lastError = "合成超时（" + c.timeoutMs + "ms）";
      else if (/fetch failed|ECONNREFUSED|ECONNRESET|other side closed/i.test(lastError)) lastError = "连不上 GPT-SoVITS（这台机没装或没开）";
      log("合成失败", lastError);
      return { ok: false, error: lastError, ms: Date.now() - t0 };
    }
  }

  /**
   * 串行队列：api_v2.py 内部用的是单个全局 vc 对象，
   * 两个 /tts 请求同时打进去会互相污染模型状态，后一个直接 400 Bad Request。
   * 实测日志里 200/400 成对出现、端口号相邻，就是并发导致的。
   * 这里把 synthesizeRaw 排队，保证任一时刻只有一个请求在飞。
   */
  let ttsQueue = Promise.resolve();
  function synthesize(text) {
    const run = () => synthesizeRaw(text);
    const next = ttsQueue.then(run, run);   // 前一个失败也继续跑下一个
    ttsQueue = next.then(() => {}, () => {}); // 不让失败污染队列
    return next;
  }

  async function probeRvc() {
    const c = cfg();
    if (!c.rvcEnabled) return { ok: false, skipped: true, error: "未启用" };
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 2000);
      const r = await fetch(c.rvcEndpoint + "/health", { signal: ctl.signal });
      clearTimeout(t);
      const j = await r.json().catch(() => ({}));
      return { ok: !!r.ok, endpoint: c.rvcEndpoint, detail: j };
    } catch (e) {
      return { ok: false, endpoint: c.rvcEndpoint, error: String(e && e.message || e) };
    }
  }

  return {
    probe,
    probeRvc,
    synthesize,
    config: cfg,
    normalize: norm,
    setConfig: (patch) => {
      const next = norm({ ...cfg(), ...(patch || {}) });
      if (setConfig) setConfig(next);
      cache.clear();
      return next;
    },
    stats: () => ({ cached: cache.size, lastError, lastMs }),
    DEFAULTS,
  };
}
