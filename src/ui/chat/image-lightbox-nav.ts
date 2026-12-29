/**
 * 图片灯箱纯导航与交互绑定辅助模块：
 * - 键盘动作映射（自适应 vs 缩放态）与带阈值/冷却的滚轮步进器；
 * - 轻量单指水平滑动绑定（含 touchcancel 与多指缩放中断，返回对称解绑函数）。
 */

export type LightboxKeyAction = 'prev' | 'next' | 'first' | 'last' | null;

export interface LightboxKeyState {
  zoomMode: 'fit' | 'custom';
  itemCount: number;
}

export interface LightboxWheelEventLike {
  deltaX: number;
  deltaY: number;
  deltaMode?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  now: number;
  zoomMode: 'fit' | 'custom';
  itemCount: number;
}

export interface LightboxWheelStepperConfig {
  threshold?: number;
  cooldownMs?: number;
  resetGapMs?: number;
}

const DEFAULT_WHEEL_THRESHOLD = 40;
const DEFAULT_WHEEL_COOLDOWN_MS = 260;
const DEFAULT_WHEEL_RESET_GAP_MS = 180;
const SWIPE_MIN_DISTANCE_PX = 48;
const SWIPE_AXIS_RATIO = 1.4;

/** 解析灯箱内的键盘导航动作：缩放态保留垂直/翻页滚动，左右方向键始终支持切换。 */
export function resolveLightboxKeyAction(
  event: { key?: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean },
  state: LightboxKeyState,
): LightboxKeyAction {
  if (state.itemCount <= 1) return null;
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  switch (event.key) {
    case 'ArrowLeft':
      return 'prev';
    case 'ArrowRight':
      return 'next';
    case 'ArrowUp':
    case 'PageUp':
      return state.zoomMode === 'fit' ? 'prev' : null;
    case 'ArrowDown':
    case 'PageDown':
      return state.zoomMode === 'fit' ? 'next' : null;
    case 'Home':
      return state.zoomMode === 'fit' ? 'first' : null;
    case 'End':
      return state.zoomMode === 'fit' ? 'last' : null;
    default:
      return null;
  }
}

/** 创建带阈值累计与冷却窗口的滚轮步进器，兼顾鼠标单格即切与触控板惯性防连跳。 */
export function createLightboxWheelStepper(config: LightboxWheelStepperConfig = {}) {
  const threshold = config.threshold ?? DEFAULT_WHEEL_THRESHOLD;
  const cooldownMs = config.cooldownMs ?? DEFAULT_WHEEL_COOLDOWN_MS;
  const resetGapMs = config.resetGapMs ?? DEFAULT_WHEEL_RESET_GAP_MS;

  let accum = 0;
  let lastEventAt = -Infinity;
  let cooldownUntil = -Infinity;

  return (input: LightboxWheelEventLike): -1 | 0 | 1 => {
    if (input.itemCount <= 1 || input.zoomMode !== 'fit' || input.ctrlKey || input.metaKey) {
      accum = 0;
      return 0;
    }
    if (input.now < cooldownUntil) {
      accum = 0;
      lastEventAt = input.now;
      return 0;
    }
    const unitScale = input.deltaMode === 1 ? 32 : input.deltaMode === 2 ? 240 : 1;
    const dx = input.deltaX * unitScale;
    const dy = input.deltaY * unitScale;
    const dominant = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
    if (!Number.isFinite(dominant) || dominant === 0) return 0;

    if (input.now - lastEventAt > resetGapMs || (accum !== 0 && Math.sign(accum) !== Math.sign(dominant))) {
      accum = 0;
    }
    lastEventAt = input.now;
    accum += dominant;

    if (Math.abs(accum) >= threshold) {
      const step: -1 | 1 = accum > 0 ? 1 : -1;
      accum = 0;
      cooldownUntil = input.now + cooldownMs;
      return step;
    }
    return 0;
  };
}

/** 绑定移动端单指水平滑动切图；多指缩放与 touchcancel 立即放弃跟踪，返回对称解绑函数。 */
export function bindLightboxSwipe(
  viewport: HTMLElement,
  options: {
    canSwipe: () => boolean;
    onStep: (delta: -1 | 1) => void;
  },
): () => void {
  let startX: number | null = null;
  let startY: number | null = null;

  const reset = () => {
    startX = null;
    startY = null;
  };

  const onTouchStart = (event: TouchEvent) => {
    if (!options.canSwipe() || event.touches.length !== 1) {
      reset();
      return;
    }
    startX = event.touches[0].clientX;
    startY = event.touches[0].clientY;
  };

  const onTouchMove = (event: TouchEvent) => {
    if (event.touches.length > 1) reset();
  };

  const onTouchEnd = (event: TouchEvent) => {
    if (startX === null || startY === null || !options.canSwipe()) {
      reset();
      return;
    }
    const endTouch = event.changedTouches[0];
    const originX = startX;
    const originY = startY;
    reset();
    if (!endTouch) return;
    const dx = endTouch.clientX - originX;
    const dy = endTouch.clientY - originY;
    if (Math.abs(dx) >= SWIPE_MIN_DISTANCE_PX && Math.abs(dx) > Math.abs(dy) * SWIPE_AXIS_RATIO) {
      options.onStep(dx < 0 ? 1 : -1);
    }
  };

  viewport.addEventListener('touchstart', onTouchStart, { passive: true });
  viewport.addEventListener('touchmove', onTouchMove, { passive: true });
  viewport.addEventListener('touchend', onTouchEnd, { passive: true });
  viewport.addEventListener('touchcancel', reset, { passive: true });

  return () => {
    viewport.removeEventListener('touchstart', onTouchStart);
    viewport.removeEventListener('touchmove', onTouchMove);
    viewport.removeEventListener('touchend', onTouchEnd);
    viewport.removeEventListener('touchcancel', reset);
  };
}
