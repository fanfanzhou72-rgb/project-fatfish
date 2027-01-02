// 右键 / 托盘菜单（原生 Menu.buildFromTemplate）
// 结构：表情 / 装扮 / 体型 / 手势 / 工具 / 设置 / 退出。
// 勾选状态全部来自渲染进程上报的 uiState（ctx.getUiState()）：
//   表情 = 单槽，当前那个打勾；装扮 = 多选，各自打勾；体型 = 单选；手势 = 单选。
// 点击只做两件事：把命令发给渲染进程执行 + 状态回写 cfg（下次启动恢复）。
import { dialog, app, shell, clipboard } from "electron";
import path from "node:path";
import * as lib from "./models.mjs";

// 官网与社群：改这里就够了
export const SITE_URL = "http://8.213.129.132/";
export const QQ_GROUP = "1129440892";

// 情绪类（来自 src/live2d/expression.ts 的 23 个表情名里筛出来的）
export const EMOTION_ITEMS = ["＞＜", "爱心眼", "黑脸", "加载", "脸红", "流泪", "流冷汗", "前倾", "圈圈眼", "屑屑眼"];
// 装扮类（参数互不重叠，可同时开）
export const PROP_ITEMS = ["黑框眼镜", "单片眼镜", "兔牙", "尾巴开关", "裙子切换", "脱鞋", "胸口衣服", "钢盆"];
// 体型（都写 Clothes2，三选一）
export const BODY_ITEMS = ["体型1", "体型2", "默认体型"];
// 手势（成对过渡，由 motion.ts 的 playGesture 处理）
export const GESTURE_ITEMS = [
  { key: "raise", label: "抚胸手（举手）" },
  { key: "finger", label: "竖手指" },
  { key: "weed", label: "狗尾草" },
];

export function emptyFace() {
  return { emotion: null, props: {}, body: "默认体型", gesture: "default" };
}

export function normalizeFace(f) {
  const base = emptyFace();
  if (!f || typeof f !== "object") return base;
  const props = {};
  for (const k of PROP_ITEMS) props[k] = !!(f.props && f.props[k]);
  return {
    emotion: typeof f.emotion === "string" && f.emotion ? f.emotion : null,
    props,
    body: BODY_ITEMS.includes(f.body) ? f.body : "默认体型",
    gesture: GESTURE_ITEMS.some((g) => g.key === f.gesture) ? f.gesture : "default",
  };
}

/**
 * 构建菜单模板。ctx 需要提供：
 *   visible / toggleVisible / quitApp / openSettings / getUiState / send / applyModel / importModel / reloadModel / log
 */
export function buildMenuTemplate(ctx) {
  const ui = normalizeFace(ctx.getUiState());
  const send = (cmd) => ctx.send(cmd);

  const emotionMenu = [
    ...EMOTION_ITEMS.map((name) => ({
      label: name,
      type: "checkbox",
      checked: ui.emotion === name,
      click: () => send({ kind: "emotion", name }),
    })),
    { type: "separator" },
    { label: "清除表情", enabled: !!ui.emotion, click: () => send({ kind: "emotion", name: "" }) },
  ];

  const propMenu = PROP_ITEMS.map((name) => ({
    label: name,
    type: "checkbox",
    checked: !!ui.props[name],
    click: () => {
      // 控制台「菜单（全部功能）」页用一次 menu() 快照点到底（ui 不会更新）→ 旧写法读死快照永远 on:true → 装扮卸不下来
      let cur = {};
      try { let st = ctx.getUiState(); if (typeof st === "string") st = JSON.parse(st || "{}"); cur = (st && st.props) || {}; } catch (e) {}
      send({ kind: "prop", name, on: !cur[name] });
    },
  }));

  const bodyMenu = BODY_ITEMS.map((name) => ({
    label: name,
    type: "radio",
    checked: ui.body === name,
    click: () => send({ kind: "body", name }),
  }));

  const gestureMenu = GESTURE_ITEMS.map((g) => ({
    label: g.label,
    type: "radio",
    checked: ui.gesture === g.key,
    click: () => send({ kind: "gesture", key: g.key }),
  }));

  // 贴图规格：模型库三个来源，radio 反映当前生效项
  let models = [];
  let activeId = null;
  try {
    models = lib.list();
    const a = lib.resolveActive(ctx.getCfg(), ctx.saveCfg, (...a) => ctx.log(...a));
    activeId = a && a.id;
  } catch (e) {
    ctx.log("菜单读模型库失败", String(e));
  }
  const specItems = models.map((m) => ({
    label: m.label + (m.ok ? "" : "（不可用：" + (m.error || "未知") + "）"),
    type: "radio",
    checked: m.id === activeId,
    enabled: !!m.ok,
    click: () => ctx.applyModel(m.id),
  }));
  if (models.length) specItems.push({ type: "separator" });
  specItems.push(
    { label: "导入模型…", click: () => ctx.importModel() },
{ label: "从 zip 导入模型…", click: () => { try { (ctx.importModelZip || (() => {}))(); } catch (e) { try { ctx.log("zip 导入失败", String(e)); } catch {} } } },
    { label: "打开模型库文件夹", click: () => { try { shell.openPath(lib.modelsRoot()); } catch (e) { ctx.log("打开模型库失败", String(e)); } } },
    { label: "管理已导入的模型…", click: () => ctx.openSettings() },
  );

  return [
    { label: ctx.visible() ? "隐藏桌宠" : "显示桌宠", click: ctx.toggleVisible },
    { type: "separator" },
    { label: "表情", submenu: emotionMenu },
    { label: "装扮", submenu: propMenu },
    { label: "体型", submenu: bodyMenu },
    { label: "手势", submenu: gestureMenu },
    // 自定义大小：档位来自 ctx.scaleSteps（等比档），勾选当前比例
    {
      label: "大小",
      submenu: (() => {
        const steps = (ctx.scaleSteps && ctx.scaleSteps.length) ? ctx.scaleSteps : [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
        const cur = (ctx.getCfg && ctx.getCfg().scale) || 1;
        const items = steps.map((v) => ({
          label: Math.round(v * 100) + "%",
          type: "radio",
          checked: Math.abs(cur - v) < 0.01,
          click: () => { try { ctx.setScale(v); } catch (e) { ctx.log("setScale 失败", String(e)); } },
        }));
        items.push({ type: "separator" });
        items.push({ label: "放大一级", accelerator: "", click: () => { try { ctx.scaleStep(1); } catch {} } });
        items.push({ label: "缩小一级", click: () => { try { ctx.scaleStep(-1); } catch {} } });
        items.push({ label: "恢复 100%", click: () => { try { ctx.setScale(1); } catch {} } });
        return items;
      })(),
    },
    {
      label: "工具",
      submenu: [
        { label: "清除全部表情", click: () => send({ kind: "clear-all" }) },
        { label: "重新加载模型", click: () => ctx.reloadModel() },
        { type: "separator" },
        { label: "导入模型…", click: () => ctx.importModel() },
{ label: "从 zip 导入模型…", click: () => { try { (ctx.importModelZip || (() => {}))(); } catch (e) { try { ctx.log("zip 导入失败", String(e)); } catch {} } } },
      ],
    },
    // 贴图规格：模型库三个来源（内置高清/内置流畅/用户导入）—— radio 反映当前生效项
    // 之前 specItems 定义了但从来没放进 return 数组（0.4.1 起就是死代码）→ 菜单里一直没有「切换模型」入口
    { label: "贴图规格", submenu: specItems },
    {
      label: "视线跟随",
      submenu: (() => {
        const presets = ctx.gazePresets || {};
        const cur = ctx.gazeCurrent ? ctx.gazeCurrent() : "natural";
        return Object.entries(presets).map(([k, v]) => ({
          label: v.label,
          type: "radio",
          checked: cur === k,
          click: () => { try { ctx.setGazePreset(k); } catch (e) { ctx.log("视线档位失败", String(e)); } },
        }));
      })(),
    },
    {
      label: "语音",
      submenu: [
        {
          label: "朗读聊天回复",
          type: "checkbox",
          checked: !!(ctx.getCfg && ctx.getCfg().tts && ctx.getCfg().tts.enabled),
          click: (item) => { try { ctx.ttsToggle(!!item.checked); } catch (e) { ctx.log("语音开关失败", String(e)); } },
        },
        {
          label: "使用我的音色（feiyu / RVC）",
          type: "checkbox",
          checked: !!(ctx.getCfg && ctx.getCfg().tts && ctx.getCfg().tts.rvcEnabled),
          click: (item) => { try { ctx.ttsSetRvc(!!item.checked); } catch (e) { ctx.log("RVC 开关失败", String(e)); } },
        },
        { label: "试听一句", click: () => { try { ctx.ttsTest(); } catch (e) { ctx.log("试听失败", String(e)); } } },
        { type: "separator" },
        { label: "选择参考音频…（音色样本）", click: () => { try { ctx.ttsPickRef(); } catch (e) { ctx.log("选参考音频失败", String(e)); } } },
        { label: "点击角色时也念出来", type: "checkbox", checked: !!(ctx.getCfg && ctx.getCfg().tts && ctx.getCfg().tts.speakClick), click: (it) => { try { ctx.ttsSet({ speakClick: !!it.checked }); } catch (e) { ctx.log("语音设置失败", String(e)); } } },
        { type: "separator" },
        {
          label: "说话速度",
          submenu: [0.8, 0.9, 1.0, 1.1, 1.25, 1.5].map((v) => ({
            label: v === 1 ? "正常（1.0×）" : v + "×",
            type: "radio",
            checked: Math.abs(((ctx.getCfg && ctx.getCfg().tts && ctx.getCfg().tts.speed) || 1) - v) < 0.01,
            click: () => { try { ctx.ttsSet({ speed: v }); } catch (e) { ctx.log("语音设置失败", String(e)); } },
          })),
        },
        {
          label: "播放音量",
          submenu: [0.5, 0.8, 1.0, 1.3, 1.6].map((v) => ({
            label: v === 1 ? "正常（1.0×）" : v + "×",
            type: "radio",
            checked: Math.abs(((ctx.getCfg && ctx.getCfg().tts && ctx.getCfg().tts.volume) || 1) - v) < 0.01,
            click: () => { try { ctx.ttsSet({ volume: v }); } catch (e) { ctx.log("语音设置失败", String(e)); } },
          })),
        },
        {
          label: "口型幅度",
          submenu: [0.5, 0.8, 1.0, 1.4, 1.8].map((v) => ({
            label: v === 1 ? "正常（1.0×）" : v + "×",
            type: "radio",
            checked: Math.abs(((ctx.getCfg && ctx.getCfg().tts && ctx.getCfg().tts.mouthGain) || 1) - v) < 0.01,
            click: () => { try { ctx.ttsSet({ mouthGain: v }); } catch (e) { ctx.log("语音设置失败", String(e)); } },
          })),
        },
        { type: "separator" },
        { label: "设置语音引擎目录…（GPT-SoVITS 装在哪）", click: () => { try { ctx.ttsPickDir(); } catch (e) { ctx.log("设置目录失败", String(e)); } } },
        { label: "启动语音服务（自动拉起两个进程）", click: () => { try { ctx.ttsStartServices(); } catch (e) { ctx.log("启动服务失败", String(e)); } } },
        { label: "检查语音服务…", click: () => { try { ctx.ttsProbe(); } catch (e) { ctx.log("探测失败", String(e)); } } },
      ],
    },
    { label: "设置", submenu: [
      // ---- 外观 ----
      { label: "外观", enabled: false },
      {
        type: "slider", label: "整体大小", min: 0.5, max: 3, step: 0.05,
        value: (ctx.getCfg && ctx.getCfg().scale) || 1,
        onChange: (v) => { try { ctx.setScale(v); } catch (e) { ctx.log("改大小失败", String(e)); } },
      },
      {
        label: "启动时自动打开", type: "checkbox",
        checked: !!(ctx.getCfg && ctx.getCfg().autoStart),
        click: () => { try { ctx.toggleAutoStart && ctx.toggleAutoStart(); } catch (e) { ctx.log("自启动失败", String(e)); } },
      },
      {
        label: "始终置顶", type: "checkbox",
        checked: (ctx.getCfg && ctx.getCfg().alwaysOnTop) !== false,
        click: () => { try { ctx.toggleAlwaysOnTop && ctx.toggleAlwaysOnTop(); } catch (e) { ctx.log("置顶失败", String(e)); } },
      },
      {
        label: "📌 固定位置", type: "checkbox",
        checked: !!(ctx.getCfg && ctx.getCfg().fixedPos),
        click: () => { try { ctx.toggleFixedPos && ctx.toggleFixedPos(); } catch (e) { ctx.log("固定失败", String(e)); } },
      },
      {
        label: "贴桌面层（不盖其他窗口）", type: "checkbox",
        checked: !!(ctx.getCfg && ctx.getCfg().stickDesktop),
        click: () => { try { ctx.toggleStickDesktop && ctx.toggleStickDesktop(); } catch (e) { ctx.log("贴桌面失败", String(e)); } },
      },
      { type: "separator" },

      // ---- 物理 ----
      { label: "物理", enabled: false },
      {
        type: "slider", label: "物理强度", min: 0, max: 100, step: 1,
        value: (ctx.getPhysics && ctx.getPhysics().strength) ?? 50,
        onChange: (v) => { try { ctx.setPhysics && ctx.setPhysics({ strength: Math.round(v) }); } catch (e) { ctx.log("物理强度失败", String(e)); } },
      },
      {
        type: "slider", label: "风力", min: 0, max: 100, step: 1,
        value: (ctx.getPhysics && ctx.getPhysics().wind) || 0,
        onChange: (v) => { try { ctx.setPhysics && ctx.setPhysics({ wind: Math.round(v) }); } catch (e) { ctx.log("风力失败", String(e)); } },
      },
      {
        type: "slider", label: "拖拽力度", min: 0, max: 100, step: 1,
        value: (ctx.getPhysics && ctx.getPhysics().dragging) ?? 60,
        onChange: (v) => { try { ctx.setPhysics && ctx.setPhysics({ dragging: Math.round(v) }); } catch (e) { ctx.log("拖拽失败", String(e)); } },
      },
      {
        label: "冻结物理", type: "checkbox",
        checked: !!(ctx.getPhysics && ctx.getPhysics().freeze),
        click: () => { try { const p = ctx.getPhysics(); ctx.setPhysics && ctx.setPhysics({ freeze: !p.freeze }); } catch (e) { ctx.log("冻结失败", String(e)); } },
      },
      { type: "separator" },

      // ---- 性能 ----
      { label: "性能", enabled: false },
      {
        type: "slider", label: "帧率上限", min: 30, max: 144, step: 1,
        value: (ctx.getCfg && ctx.getCfg().maxFps) || 60,
        onChange: (v) => { try { ctx.setMaxFps && ctx.setMaxFps(Math.round(v)); } catch (e) { ctx.log("帧率失败", String(e)); } },
      },
      {
        label: "省电模式（30 帧）", type: "checkbox",
        checked: ((ctx.getCfg && ctx.getCfg().maxFps) || 60) <= 30,
        click: () => {
          try {
            const cur = (ctx.getCfg && ctx.getCfg().maxFps) || 60;
            ctx.setMaxFps && ctx.setMaxFps(cur <= 30 ? 60 : 30);
          } catch (e) { ctx.log("省电模式失败", String(e)); }
        },
      },
      { type: "separator" },

      // ---- 语音 ----
      { label: "语音", enabled: false },
      {
        type: "slider", label: "说话速度", min: 0.5, max: 2, step: 0.05,
        value: (ctx.getTtsCfg && ctx.getTtsCfg().speed) || 1.1,
        onChange: (v) => { try { ctx.setTts && ctx.setTts({ speed: Math.round(v * 100) / 100 }); } catch (e) { ctx.log("语速失败", String(e)); } },
      },
      {
        type: "slider", label: "播放音量", min: 0, max: 2, step: 0.05,
        value: (ctx.getTtsCfg && ctx.getTtsCfg().volume) ?? 1,
        onChange: (v) => { try { ctx.setTts && ctx.setTts({ volume: Math.round(v * 100) / 100 }); } catch (e) { ctx.log("音量失败", String(e)); } },
      },
      {
        type: "slider", label: "口型幅度", min: 0.2, max: 2, step: 0.05,
        value: (ctx.getTtsCfg && ctx.getTtsCfg().mouthGain) || 1,
        onChange: (v) => { try { ctx.setTts && ctx.setTts({ mouthGain: Math.round(v * 100) / 100 }); } catch (e) { ctx.log("口型失败", String(e)); } },
      },
      {
        label: "点击时朗读", type: "checkbox",
        checked: !!(ctx.getTtsCfg && ctx.getTtsCfg().speakClick),
        click: () => { try { ctx.setTts && ctx.setTts({ speakClick: !ctx.getTtsCfg().speakClick }); } catch (e) { ctx.log("朗读开关失败", String(e)); } },
      },
      { label: "试听一句", click: () => { try { ctx.ttsTest && ctx.ttsTest(); } catch (e) { ctx.log("试听失败", String(e)); } } },
      { type: "separator" },

      // ---- 维护 ----
      { label: "维护", enabled: false },
      { label: "重新加载模型", click: () => { try { ctx.reloadModel && ctx.reloadModel(); } catch (e) { ctx.log("重载失败", String(e)); } } },
      { label: "打开控制台…", click: () => { try { ctx.openConsole && ctx.openConsole(); } catch (e) { ctx.log("控制台失败", String(e)); } } },
      { label: "QQ 接入面板…", click: () => { try { ctx.openQQPanel && ctx.openQQPanel(); } catch (e) { ctx.log("QQ 面板失败", String(e)); } } },
      { label: "聊天场景（大窗）", click: () => { try { ctx.openChatScene && ctx.openChatScene(); } catch (e) {} } },
      { label: "检查更新…", click: () => { try { ctx.checkUpdate && ctx.checkUpdate(); } catch (e) {} } },
      { label: "打开配置目录", click: () => { try { shell.openPath(path.dirname(ctx.getCfgPath())); } catch (e) { ctx.log("打开目录失败", String(e)); } } },
      { label: "打开日志", click: () => { try { shell.openPath(app.getPath("userData")); } catch (e) { ctx.log("打开日志失败", String(e)); } } },

      // ---- 官网 / 社群 ----
      { label: "打开官网", click: () => { try { shell.openExternal(SITE_URL); } catch (e) { ctx.log("打开官网失败", String(e)); } } },
      { label: "加入 QQ 群（" + QQ_GROUP + "）", click: () => { try {
          clipboard.writeText(QQ_GROUP);
          dialog.showMessageBox({
            type: "info",
            title: "加入 QQ 群",
            message: "群号 " + QQ_GROUP + " 已复制",
            detail: "打开 QQ，搜索这串数字就能找到。\n\n群里有新版测试、模型导入、语音配置这些问题的讨论。",
            buttons: ["知道了"],
            noLink: true,
          });
        } catch (e) { ctx.log("加群失败", String(e)); } } },

      { label: "关于（作者 小虾仁）", click: () => { try { ctx.about(); } catch (e) { ctx.log("关于失败", String(e)); } } },
    ] },
    { type: "separator" },
    { type: "separator" },
    { label: "打开官网", click: () => { try { shell.openExternal(SITE_URL); } catch (e) { ctx.log("打开官网失败", String(e)); } } },
    { label: "加入 QQ 群（" + QQ_GROUP + "）", click: () => { try {
        clipboard.writeText(QQ_GROUP);
        dialog.showMessageBox({
          type: "info",
          title: "加入 QQ 群",
          message: "群号 " + QQ_GROUP + " 已复制",
          detail: "打开 QQ，搜索这串数字就能找到。",
          buttons: ["知道了"],
          noLink: true,
        });
      } catch (e) { ctx.log("加群失败", String(e)); } } },
    { label: "关于（作者 小虾仁）", click: () => { try { ctx.about(); } catch (e) { ctx.log("关于失败", String(e)); } } },
    { label: "退出", click: ctx.quitApp },
  ];
}


// ---- 把原生菜单模板序列化成纯 JSON，交给渲染层画 HTML 菜单 ----
// click 回调不能跨进程传，抽成 id → handler 表，点击时按 id 回来执行。
// 这样菜单外观可以完全自定义（毛玻璃/渐变/动画），行为一个都不变。
export function serializeTemplate(template) {
  const handlers = new Map();
  let seq = 0;

  const walk = (items) => {
    if (!Array.isArray(items)) return [];
    return items.map((it) => {
      if (!it) return null;
      if (it.type === "separator") return { type: "separator" };
      const node = {
        id: "mi" + (++seq),
        label: it.label || "",
        type: it.type || "normal",
        checked: !!it.checked,
        enabled: it.enabled === undefined ? true : !!it.enabled,
      };
      // 滑块：把 range 参数带过去，渲染层画 <input type=range>
      if (it.type === "slider" || it.kind === "slider") {
        node.type = "slider";
        node.value = Number(it.value) || 0;
        node.min = it.min === undefined ? 0 : Number(it.min);
        node.max = it.max === undefined ? 100 : Number(it.max);
        node.step = it.step === undefined ? 1 : Number(it.step);
        node.unit = it.unit || "";
        node.display = it.display || null;
        if (node.enabled && typeof it.onChange === "function") handlers.set(node.id + ":slide", it.onChange);
      }
      if (node.enabled && typeof it.click === "function") {
        // 把 node 一起传进去：checkbox / radio 的 click 实现要读 item.checked 判断当前状态，
        // 之前直接存 it.click 再 fn()，item 是 undefined → 抛
        // "Cannot read properties of undefined (reading 'checked')"，
        // 语音开关 / RVC 开关 / 语音设置三项因此全废。
        handlers.set(node.id, () => {
          // Match native Electron checkbox semantics: clicked item carries the new checked state.
          if (node.type === "checkbox") node.checked = !node.checked;
          return it.click(node);
        });
      }
      if (Array.isArray(it.submenu)) {
        // 带子菜单的父项本来就没有 click，不能因此判成禁用
        node.submenu = walk(it.submenu);
        if (!node.submenu.length) node.enabled = false;
      } else if (typeof it.click !== "function" && !(node.type === "slider" && typeof it.onChange === "function")) {
        node.enabled = false;
      }
      return node;
    }).filter(Boolean);
  };

  const tree = walk(template);
  return { tree, handlers };
}