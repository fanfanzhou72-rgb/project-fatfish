const { contextBridge, ipcRenderer, webUtils } = require("electron");

// 渲染进程能拿到的全部原生能力都在这张白名单里；不开 nodeIntegration、不改 contextIsolation
contextBridge.exposeInMainWorld("pet", {
  // 穿透：光标是否压在角色不透明像素上
  onGaze: (cb) => { const h = (_e, d) => { try { cb(d); } catch (e) { console.error("[pet-src] gaze", e); } }; ipcRenderer.on("pet:gaze", h); return () => ipcRenderer.removeListener("pet:gaze", h); },
  hover: (hit) => ipcRenderer.send("pet:hover", hit),
  // 0.5.1 场景聊天窗：把桌面模型的 509 个参数实时同步过去（主窗 → 主进程 → 场景窗）
  sendModelParams: (arr) => ipcRenderer.send("pet:model-params", arr),
  onModelParams: (cb) => { const h = (_e, d) => { try { cb(d); } catch (e) {} }; ipcRenderer.on("scene:model-params", h); return () => ipcRenderer.removeListener("scene:model-params", h); },
  // 拖动：按下 / 移动（传屏幕坐标）/ 松手
  dragStart: () => ipcRenderer.send("pet:drag-start"),
  dragMove: (sx, sy) => ipcRenderer.send("pet:drag-move", sx, sy),
  dragEnd: () => ipcRenderer.send("pet:drag-end"),
  // 右键菜单：走主进程的原生 menu.popup({ window })
  contextMenu: () => ipcRenderer.send("pet:context-menu"),
  // 渲染进程就绪（含 reload 后）：上报当前 hover 状态，主进程据此重置穿透与帧率档
  ready: (state) => ipcRenderer.send("pet:ready", state),
  // 「正在忙」上报：动作播放 / 对话流式输出 -> 主进程把帧率顶到 ACTIVE
  activity: (name, on) => ipcRenderer.send("pet:activity", name, on),
  resize: (w, h) => ipcRenderer.send("pet:resize", w, h),
  quit: () => ipcRenderer.send("pet:quit"),
  settings: () => ipcRenderer.send("pet:settings"),
  devtools: () => ipcRenderer.send("pet:devtools"),
  info: () => ipcRenderer.invoke("pet:info"),
  onSize: (cb) => ipcRenderer.on("pet:size", (_e, d) => cb(d)),
  onPointer: (cb) => ipcRenderer.on("pet:pointer", (_e, d) => cb(d)),
  // null = 停 ticker；数字 = 该档位的 maxFPS
  onFps: (cb) => ipcRenderer.on("pet:fps", (_e, d) => cb(d)),
  onFlags: (cb) => ipcRenderer.on("pet:flags", (_e, d) => cb(d)),
});

// ---- AI 对话桥：独立命名空间 petAi（不覆盖上面的 pet；API Key 永不下发，只给 hasKey）----
// 主窗只转发文字，用本次请求 ID 补回检索所得的图片，禁止传入本地文件路径。
const searchPhotos = new Map();
// 只回传插件请求编号与错误码，避免聊天失败后 QQ 一直空等。
ipcRenderer.on("chat:error", (_e, d) => {
  if (typeof d?.id === "string" && d.id.startsWith("pp-")) {
    ipcRenderer.send("pet:event", "chat-error", {id:d.id, code:String(d.code || "UNKNOWN")});
  }
});
ipcRenderer.on("chat:done", (_e, d) => {
  if (d?.model !== "bing" || !d.id?.startsWith("pp-") || !d.images?.[0]?.dataUrl) return;
  searchPhotos.set(d.id, d.images[0].dataUrl);
  setTimeout(() => searchPhotos.delete(d.id), 30000);
});
const aiOn = (ch, cb) => { const h = (_e, d) => { try { cb(d); } catch (e) { console.error("[pet-src] ai bridge", ch, e); } }; ipcRenderer.on(ch, h); return () => ipcRenderer.removeListener(ch, h); };
contextBridge.exposeInMainWorld("petAi", {
  send: (id, text, extra) => ipcRenderer.send("chat:send", Object.assign({ id, text }, extra || {})),
  openSource: url => ipcRenderer.invoke("chat:source", url),
  abort: () => ipcRenderer.send("chat:abort"),
  history: (n) => ipcRenderer.invoke("chat:history", n),
  getSettings: () => ipcRenderer.invoke("settings:get"),
  setSettings: (patch) => ipcRenderer.invoke("settings:set", patch),
  onChunk: (cb) => aiOn("chat:chunk", cb),
  onDone: (cb) => aiOn("chat:done", cb),
  onError: (cb) => aiOn("chat:error", cb),
  // 真实进度：DSH 的 --json 会报 turn_start / step_start / step_end / thinking
  onProgress: (cb) => aiOn("chat:progress", cb),
  onEmotion: (cb) => aiOn("pet:emotion", cb),
  onProactive: (cb) => aiOn("chat:proactive", cb),
});


// ---- 模型管理桥（本轮末尾追加；上面的既有行一行未动）----
// 模型列表 / 当前生效模型 / 导入 / 删除 / 切换 / 重新加载 + 外观状态上报与命令接收
const modelOn = (ch, cb) => { const h = (_e, d) => { try { cb(d); } catch (e) { console.error("[pet-src] model bridge", ch, e); } }; ipcRenderer.on(ch, h); return () => ipcRenderer.removeListener(ch, h); };
contextBridge.exposeInMainWorld("petModels", {
  active: () => ipcRenderer.invoke("models:active"),
  list: () => ipcRenderer.invoke("models:list"),
  face: () => ipcRenderer.invoke("models:face"),
  import: () => ipcRenderer.invoke("models:import"),
  importPath: (dir) => ipcRenderer.invoke("models:import-path", dir),
  // 0.4.10 · 拖 zip 换模型：zip 路径 → 主进程解压导入；pathForFile 拿拖进来的 File 的真实路径
  importZip: (zipPath) => ipcRenderer.invoke("models:import-zip", zipPath),
  importZipDialog: () => ipcRenderer.invoke("models:import-zip-dialog"),
  zipPreview: (zipPath) => ipcRenderer.invoke("models:zip-preview", zipPath),
  zipCommit: (id) => ipcRenderer.invoke("models:zip-commit", id),
  zipCancel: (id) => ipcRenderer.invoke("models:zip-cancel", id),
  pathForFile: (file) => { try { return webUtils.getPathForFile(file) || ""; } catch (e) { return (file && file.path) || ""; } },
  remove: (id) => ipcRenderer.invoke("models:remove", id),
  switchTo: (id) => ipcRenderer.invoke("models:switch", id),
  reload: () => ipcRenderer.send("models:reload"),
  openFolder: () => ipcRenderer.send("models:open-folder"),
  // 外观状态上报（主进程据此勾选右键菜单并写 cfg.face）
  uiState: (s) => ipcRenderer.send("pet:ui-state", s),
  // 主进程命令：{ kind: emotion|prop|body|gesture|clear-all|reload }
  // 插件 model.* 查询（主进程同步等回应）
  reportEvent: (kind, payload) => {
    if (kind === "chat" && searchPhotos.has(payload?.id)) {
      payload = { ...payload, photo: searchPhotos.get(payload.id) };
      searchPhotos.delete(payload.id);
    }
    ipcRenderer.send("pet:event", kind, payload);
  },
  onPluginQuery: (cb) => { const h = (_e, q) => { try { cb(q); } catch (e) { console.error("[pet-src] plugin query", e); } }; ipcRenderer.on("plugins:model-query", h); return () => ipcRenderer.removeListener("plugins:model-query", h); },
  answerPluginQuery: (kind, data) => ipcRenderer.send("plugins:model-answer", { kind, data }),
  onPluginChat: (cb) => { const h = (_e, d) => { try { cb(d); } catch (e) { console.error("[pet-src] plugin chat", e); } }; ipcRenderer.on("plugins:chat", h); return () => ipcRenderer.removeListener("plugins:chat", h); },
  onCommand: (cb) => modelOn("pet:command", cb),
});

// ---- 物理桥（本轮新增；上面既有行一行未动）----
// cfg.physics 是唯一真源，主进程改完推 physics:change，渲染侧只读不改优先级
const physOn = (ch, cb) => { const h = (_e, d) => { try { cb(d); } catch (e) { console.error("[pet-src] physics bridge", ch, e); } }; ipcRenderer.on(ch, h); return () => ipcRenderer.removeListener(ch, h); };
contextBridge.exposeInMainWorld("petPhysics", {
  get: () => ipcRenderer.invoke("physics:get"),
  set: (patch) => ipcRenderer.invoke("physics:set", patch),
  probe: (d) => ipcRenderer.send("physics:probe", d),
  onChange: (cb) => physOn("physics:change", cb),
});

// ---- 插件桥（本轮末尾追加；上面既有行一行未动）----
// 插件在独立进程里跑，这里只是主进程那套 host 的遥控面板；渲染进程没有插件代码执行权
const pluginOn = (ch, cb) => { const h = (_e, d) => { try { cb(d); } catch (e) { console.error("[pet-src] plugin bridge", ch, e); } }; ipcRenderer.on(ch, h); return () => ipcRenderer.removeListener(ch, h); };
contextBridge.exposeInMainWorld("petChatScene", {
  stateGet: () => ipcRenderer.invoke("chatscene:state-get"),
  stateSet: (patch) => ipcRenderer.invoke("chatscene:state-set", patch),
  bgPick: () => ipcRenderer.invoke("chatscene:bg-pick"),
  bgSet: (p) => ipcRenderer.invoke("chatscene:bg-set", p),
  libPick: () => ipcRenderer.invoke("chatscene:lib-pick"),
  libSelect: (p) => ipcRenderer.invoke("chatscene:lib-select", p),
  libRemove: (p) => ipcRenderer.invoke("chatscene:lib-remove", p),
  bgClear: () => ipcRenderer.invoke("chatscene:bg-clear"),
  imgRead: (p) => ipcRenderer.invoke("chatscene:img-read", p),
  exportChat: (text) => ipcRenderer.invoke("chatscene:chat-export", text),
  proactiveGet: () => ipcRenderer.invoke("chatscene:proactive-get"),
  proactiveSet: (patch) => ipcRenderer.invoke("chatscene:proactive-set", patch),
  touch: () => ipcRenderer.invoke("chatscene:touch"),
  profileGet: () => ipcRenderer.invoke("chatscene:profile-get"),
  profileSet: (t) => ipcRenderer.invoke("chatscene:profile-set", t),
  personaGet: () => ipcRenderer.invoke("chatscene:persona-get"),
  personaSet: (t, previous) => ipcRenderer.invoke("chatscene:persona-set", t, previous),
  personaPreview: (card, text) => ipcRenderer.invoke("chatscene:persona-preview", card, text),
  avatarPick: (role) => ipcRenderer.invoke("chatscene:avatar-pick", role),
  avatarClear: (role) => ipcRenderer.invoke("chatscene:avatar-clear", role),
  pathForFile: (f) => { try { return webUtils.getPathForFile(f) || ""; } catch (e) { return (f && f.path) || ""; } },
});
contextBridge.exposeInMainWorld("petPlugins", {
  list: () => ipcRenderer.invoke("plugins:list"),
  enable: (id) => ipcRenderer.invoke("plugins:enable", id),
  disable: (id) => ipcRenderer.invoke("plugins:disable", id),
  rescan: () => ipcRenderer.invoke("plugins:rescan"),
  install: (filePath) => ipcRenderer.invoke("plugins:install", filePath),
  getConfig: (id) => ipcRenderer.invoke("plugins:config-get", id),
  setConfig: (id, patch) => ipcRenderer.invoke("plugins:config-set", id, patch),
    logTail: (n) => ipcRenderer.invoke("plugins:log-tail", n),
  chooseQQLauncher: () => ipcRenderer.invoke("qq:launcher"),
  qqStatus: () => ipcRenderer.invoke("qq:status"),
  menuPreview: () => ipcRenderer.invoke("plugins:menu-preview"),
  openDir: () => ipcRenderer.send("plugins:open-dir"),
  openLog: () => ipcRenderer.send("plugins:open-log"),
  onChange: (cb) => pluginOn("plugins:change", cb),
});
// ---- 摄像头面捕桥（本轮末尾追加；上面的既有行一行未动）----
// 开关/参数只在主进程 cfg 里；渲染进程拿到的画面永不过 IPC
const faceOn = (ch, cb) => { const h = (_e, d) => { try { cb(d); } catch (e) { console.error("[pet-src] face bridge", ch, e); } }; ipcRenderer.on(ch, h); return () => ipcRenderer.removeListener(ch, h); };
contextBridge.exposeInMainWorld("petFace", {
  get: () => ipcRenderer.invoke("face:get"),
  set: (patch) => ipcRenderer.invoke("face:set", patch),
  status: (d) => ipcRenderer.send("face:status", d),
  probe: (d) => ipcRenderer.send("face:probe", d),
  onChange: (cb) => faceOn("face:change", cb),
  onCommand: (cb) => faceOn("face:cmd", cb),
});

// ---- 尺寸桥（末尾追加）：自定义大小 ----
contextBridge.exposeInMainWorld("petSize", {
  get: () => ipcRenderer.invoke("size:get"),
  set: (s) => ipcRenderer.invoke("size:set", s),
  step: (dir) => ipcRenderer.invoke("size:step", dir),
});

// ---- 语音桥（末尾追加）：本地 GPT-SoVITS ----
contextBridge.exposeInMainWorld("petMenu", {
  // 主进程把菜单模板序列化成纯 JSON，渲染层画 HTML 菜单
  showHtml: (pos) => ipcRenderer.invoke("menu:show-html", pos),
  // 液态玻璃底图：抓一次桌面，给菜单当"背后内容"
  captureDesktop: () => ipcRenderer.invoke("glass:capture-desktop"),
  clickHtml: (id) => ipcRenderer.invoke("menu:click-html", id),
  slideHtml: (id, v) => ipcRenderer.invoke("menu:slide-html", id, v),
  onRequest: (cb) => ipcRenderer.on("menu:request", () => cb()),
});

contextBridge.exposeInMainWorld("petTts", {
  probe: () => ipcRenderer.invoke("tts:probe"),
  probeRvc: () => ipcRenderer.invoke("tts:probe-rvc"),
  speak: (text) => ipcRenderer.invoke("tts:speak", text),
  getConfig: () => ipcRenderer.invoke("tts:config"),
  setConfig: (patch) => ipcRenderer.invoke("tts:config", patch),
  stats: () => ipcRenderer.invoke("tts:stats"),
  // 预生成台词音频：索引 + 读取
  getPresetLines: (texts) => ipcRenderer.invoke("tts:preset-index", texts),
  // HTML 菜单：主进程序列化菜单模板，渲染层自己画
  petMenu: {
    showHtml: (pos) => ipcRenderer.invoke("menu:show-html", pos),
    clickHtml: (id) => ipcRenderer.invoke("menu:click-html", id),
    onRequest: (cb) => ipcRenderer.on("menu:request", () => cb()),
  },
  readPreset: (file) => ipcRenderer.invoke("tts:preset-read", file),
  // 主进程触发「说一句」（菜单试听 / 未来事件播报）
  onCfgChanged: (cb) => { const h = (_e, d) => { try { cb(d); } catch (e) { console.error("[pet-src] tts cfg", e); } }; ipcRenderer.on("tts:cfg-changed", h); return () => ipcRenderer.removeListener("tts:cfg-changed", h); },
  onSay: (cb) => { const h = (_e, t) => { try { cb(t); } catch (e) { console.error("[pet-src] tts say", e); } }; ipcRenderer.on("tts:say", h); return () => ipcRenderer.removeListener("tts:say", h); },
});

// 控制台窗口（console.html）用的数据桥
contextBridge.exposeInMainWorld("petConsole", {
  stats: () => ipcRenderer.invoke("console:stats"),
  menu: () => ipcRenderer.invoke("console:menu"),
  menuClick: (id) => ipcRenderer.invoke("console:menu-click", id),
  menuSlide: (id, v) => ipcRenderer.invoke("console:menu-slide", id, v),
  diaryRead: (d) => ipcRenderer.invoke("console:diary-read", d),
  openQQPanel: () => ipcRenderer.send("console:qq-open"),
  openChatScene: () => ipcRenderer.send("console:chat-scene-open"),
  memorySea: () => ipcRenderer.invoke("console:memorysea"),
});


