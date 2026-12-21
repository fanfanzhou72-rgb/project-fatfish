// 帧率档位：纯函数，方便单测；主进程只管喂状态、发结果
export const ACTIVE_FPS = 60;
export const IDLE_FPS = 30;
export const LOW_FPS = 15;
// 无操作多久滑到 IDLE 档
export const IDLE_AFTER_MS = 5000;

/**
 * 根据当前状态算目标帧率。
 * 返回 null 表示「停 ticker」——注意 maxFPS=0 是解除限制，不是停止，隐藏时必须单独停。
 *
 * 优先级（从高到低）：
 *   1. 窗口不可见          -> null（直接停）
 *   2. 拖动中 / 有活动任务（动作、对话流式输出） -> ACTIVE（正在发生的手势绝不降档）
 *   3. 全屏应用 / 电池供电  -> LOW
 *   4. 悬停命中 / 5 秒内有操作 -> ACTIVE
 *   5. 其余                -> IDLE
 */
export function pickFps(s) {
  if (s.hidden) return null;
  if (s.dragging || s.busy) return ACTIVE_FPS;
  if (s.fullscreen || s.onBattery) return LOW_FPS;
  if (s.hover || (s.sinceInteraction ?? Infinity) < IDLE_AFTER_MS) return ACTIVE_FPS;
  return IDLE_FPS;
}

export function describeFps(v) {
  if (v === null || v === undefined) return "stop";
  if (v === ACTIVE_FPS) return "ACTIVE " + ACTIVE_FPS;
  if (v === IDLE_FPS) return "IDLE " + IDLE_FPS;
  if (v === LOW_FPS) return "LOW " + LOW_FPS;
  return String(v);
}
