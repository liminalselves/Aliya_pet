/** 舞台叠加层定位（台词气泡、聊天入口、贴边提示）、模型视口矩阵、拖拽风力与首帧上报。 */

import type { PlatformKind } from '../platform';
import type { DialogueBubble } from '../dialogue/bubble';
import type { AndroidDialogueBubble } from '../dialogue/android-bubble';
import type { LiftPose } from '../lift-pose';
import type { PinballPhysics } from '../pinball';
import type { BoxRect } from './hit-mask';
import type { StaticBounds } from './geometry';

export interface BubblePositionHost {
  readonly bubble: DialogueBubble | null;
  readonly androidBubble: AndroidDialogueBubble | null;
  readonly chatPanelVisible: boolean;
  readonly wrapWindow: boolean;
  readonly dpr: number;
  readonly screenW: number;
  readonly screenH: number;
  bubbleFitKey: string;
  bubbleFitW: number;
  bubbleFitH: number;
  getDynamicBounds(): StaticBounds | null;
  getViewportTransform(): { scale: number; originX: number; originY: number };
  getShownSizeFactor(): number;
  refreshShellMetrics(): void;
  bubbleFontFor(factor: number): number;
  fitBubble(el: HTMLElement, opts: { viewportWidth: number; viewportHeight: number; baseFont: number }): { width: number; height: number };
}

/** 气泡锚定角色头部：字号与宽度随人物显示大小等比，钳在可用区域内。 */
export function positionDialogueBubble(host: BubblePositionHost, rect: BoxRect): void {
  const bubble = host.bubble;
  // 回复面板弹出时台词立即让位（淡出），不与回复卡叠在一起。
  if (bubble?.isActive && host.chatPanelVisible) bubble.cancel();
  if (!bubble?.isActive) {
    if (bubble?.el.classList?.contains('closing')) host.androidBubble?.close();
    else host.androidBubble?.hide();
    return;
  }
  const b = host.getDynamicBounds();
  if (!b) {
    host.androidBubble?.hide();
    return;
  }
  const t = host.getViewportTransform();
  // 头顶 = 实际渲染变换下的包围盒顶边（含缩放补间与动作），画布内 CSS 坐标。
  const headY = (t.originY - b.maxY * t.scale) / host.dpr;
  const font = host.bubbleFontFor(host.getShownSizeFactor());
  if (host.androidBubble) {
    // 独立气泡窗口不受人物窗裁切，壳侧钳在屏幕内；可用宽只受屏幕限制。
    if (!(host.screenW > 0 && host.screenH > 0)) host.refreshShellMetrics();
    const screenW = host.screenW > 0 ? host.screenW : rect.width;
    const screenH = host.screenH > 0 ? host.screenH : rect.height * 2;
    host.androidBubble.sync(bubble.el.textContent ?? '', rect.width / 2, headY, screenW - 16, screenH * 0.5, font);
    return;
  }
  const el = bubble.el;
  // 可用区域：悬浮窗旧壳只有人物窗；其余取整个外窗（舞台缩到人物大小，气泡可超出舞台）。
  const availW = host.wrapWindow ? rect.width : window.innerWidth;
  const availH = host.wrapWindow ? rect.height : window.innerHeight;
  const fitKey = `${el.textContent}|${font}|${Math.round(availW)}x${Math.round(availH)}|${Math.round(rect.left)}`;
  if (fitKey !== host.bubbleFitKey) {
    host.bubbleFitKey = fitKey;
    const fit = host.fitBubble(el, { viewportWidth: availW, viewportHeight: availH, baseFont: font });
    host.bubbleFitH = fit.height;
    host.bubbleFitW = fit.width;
  }
  // 水平：对准人物中线，钳在外窗内（气泡比舞台宽时 margin auto 居中会失效，统一显式定位）。
  const center = rect.width / 2;
  const minLeft = 4 - (host.wrapWindow ? 0 : rect.left);
  const maxLeft = (host.wrapWindow ? rect.width : window.innerWidth - rect.left) - host.bubbleFitW - 4;
  const left = Math.min(Math.max(center - host.bubbleFitW / 2, minLeft), Math.max(minLeft, maxLeft));
  el.style.margin = '0';
  el.style.right = 'auto';
  el.style.left = `${Math.round(left)}px`;
  // 尾巴始终指向人物中线（气泡被钳在屏幕边时尾巴不跟着偏）。
  el.style.setProperty('--tail-x', `${Math.round(center - left)}px`);
  // 垂直：头顶上方留与字号成比例的间隙；舞台上方的透明外窗也可以容纳气泡，只钳在外窗顶边内。
  const top = Math.max(4 - (host.wrapWindow ? 0 : rect.top), headY - host.bubbleFitH - font * 0.3);
  el.style.top = `${Math.round(top)}px`;
}

export interface LauncherPositionHost {
  readonly launcher: HTMLElement | null;
  readonly wrapWindow: boolean;
  readonly deskCapacityReady: boolean;
  readonly modelBoundsH: number;
  readonly renderMarginRatio: number;
  readonly windowMarginRatio: number;
  readonly launcherGapCss: number;
  launcherBottomCss: number;
  launcherLeftCss: number;
  launcherScaleK: number;
  getStaticBounds(): StaticBounds | null;
  getShownStageRectCss(): BoxRect;
  readCanvasRect(): BoxRect;
  markLauncherRectDirty?(): void;
}

/** 聊天入口逐帧钉在角色脚底并随缩放档位等比缩放。 */
export function positionChatLauncher(host: LauncherPositionHost, canvasRect?: BoxRect): void {
  const launcher = host.launcher;
  if (!launcher || launcher.hidden || host.wrapWindow) return;
  const b = host.getStaticBounds();
  if (!b) return;
  const rect = host.deskCapacityReady ? host.getShownStageRectCss() : (canvasRect ?? host.readCanvasRect());
  if (!rect.height) return;
  const s = rect.height / host.renderMarginRatio / (host.modelBoundsH || 1);
  const feetCss = rect.top + rect.height / 2 - b.minY * s;
  const bottom = Math.max(4, Math.round(window.innerHeight - feetCss + host.launcherGapCss));
  const left = Math.round(rect.left + rect.width / 2);
  let layoutChanged = false;
  if (bottom !== host.launcherBottomCss || left !== host.launcherLeftCss) {
    host.launcherBottomCss = bottom;
    host.launcherLeftCss = left;
    launcher.style.bottom = `${bottom}px`;
    launcher.style.left = `${left}px`;
    layoutChanged = true;
  }
  const k = Math.round(Math.min(1.6, Math.max(0.7, rect.height / (675 * host.windowMarginRatio))) * 1000) / 1000;
  if (k !== host.launcherScaleK) {
    host.launcherScaleK = k;
    launcher.style.setProperty('--launcher-k', String(k));
    layoutChanged = true;
  }
  // 带文字的按钮约 70px（未缩放）：人物剪影宽装不下时收成圆形图标按钮，避免按钮比人还宽。
  const compact = rect.width / host.renderMarginRatio < 76 * k;
  if (compact !== launcher.classList.contains('compact')) {
    launcher.classList.toggle('compact', compact);
    layoutChanged = true;
  }
  if (layoutChanged) host.markLauncherRectDirty?.();
}

export interface ModelViewportTransform {
  scale: number;
  originX: number;
  originY: number;
}

export interface ModelViewportTransformOpts {
  wrapWindow: boolean;
  platform: PlatformKind;
  chatViewOpen: boolean;
  canvasWidth: number;
  canvasHeight: number;
  dpr: number;
  contentScaleCss: number;
  originCssX: number;
  originCssY: number;
  appliedRectX: number;
  appliedRectY: number;
  boundsAspect: number;
  boundsH: number;
  renderMarginRatio: number;
  tweenCss: number | null;
  getStaticBounds: () => StaticBounds;
}

/** 模型 → backing-store 像素：渲染与命中反解共享同一变换。 */
export function computeModelViewportTransform(opts: ModelViewportTransformOpts): ModelViewportTransform {
  if (opts.wrapWindow) {
    const baseScale = opts.contentScaleCss * opts.dpr;
    const baseOriginX = (opts.originCssX - opts.appliedRectX) * opts.dpr;
    const baseOriginY = (opts.originCssY - opts.appliedRectY) * opts.dpr;
    // 悬浮窗缩放补间：外窗已一次给足终点尺寸，角色在窗内以静态脚底为锚过渡。
    if (opts.tweenCss == null || opts.contentScaleCss <= 0) {
      return { scale: baseScale, originX: baseOriginX, originY: baseOriginY };
    }
    const k = opts.tweenCss / opts.contentScaleCss;
    const b = opts.getStaticBounds();
    const footX = baseOriginX + ((b.minX + b.maxX) / 2) * baseScale;
    const footY = baseOriginY - b.minY * baseScale;
    return {
      scale: baseScale * k,
      originX: footX + (baseOriginX - footX) * k,
      originY: footY + (baseOriginY - footY) * k,
    };
  }
  // 包围盒适配，与 native SetupModelMatrix/Render 的布局口径一致。
  const fitH = (opts.chatViewOpen || opts.platform === 'android')
    ? Math.min(opts.canvasHeight, opts.canvasWidth / opts.boundsAspect)
    : opts.canvasHeight;
  const natural = fitH / opts.renderMarginRatio / opts.boundsH;
  const originX = opts.canvasWidth / 2;
  const originY = opts.canvasHeight / 2;
  if (opts.tweenCss == null || natural <= 0) {
    return { scale: natural, originX, originY };
  }
  // 以静态脚底为锚缩放（缓冲坐标未镜像；镜像是画布 CSS 翻转）：脚底不动，角色向上生长/收缩。
  const k = opts.tweenCss * opts.dpr / natural;
  const b = opts.getStaticBounds();
  const footX = originX + ((b.minX + b.maxX) / 2) * natural;
  const footY = originY - b.minY * natural;
  return {
    scale: natural * k,
    originX: footX + (originX - footX) * k,
    originY: footY + (originY - footY) * k,
  };
}

export interface DragPhysicsWindState {
  windX: number;
  windY: number;
  active: boolean;
}

export interface DragPhysicsWindOpts {
  dt: number;
  reduceMotion: boolean;
  mirror: boolean;
  dragging: boolean;
  nativeDragging: boolean;
  lift: LiftPose | undefined;
  pinball: PinballPhysics | undefined;
  state: DragPhysicsWindState;
  setPhysicsWind: ((wx: number, wy: number) => void) | undefined;
}

/** 拖拽/弹球运动产生的惯性风力平滑结算，驱动头发与裙摆物理。 */
export function stepDragPhysicsWind(opts: DragPhysicsWindOpts): void {
  const { dt, reduceMotion, mirror, dragging, nativeDragging, lift, pinball, state, setPhysicsWind } = opts;
  const pinballMoving = !reduceMotion && !!(pinball?.bouncing);
  const windSourceActive = !reduceMotion && ((lift?.active ?? false) || dragging || nativeDragging || pinballMoving);
  if (!windSourceActive && !state.active) return;
  const dir = mirror ? -1 : 1;
  const wxTarget = pinballMoving
    ? Math.max(-0.7, Math.min(0.7, (-pinball!.vx / 1500) * 0.65 * dir))
    : (windSourceActive ? Math.max(-0.7, Math.min(0.7, ((lift?.angle ?? 0) / 9) * 0.65 * dir)) : 0);
  const wyTarget = pinballMoving
    ? Math.max(-0.8, Math.min(0.8, (-pinball!.vy / 1500) * 0.65))
    : (windSourceActive ? Math.max(-0.8, Math.min(0.8, (lift?.bounce ?? 0) * 0.8)) : 0);
  const wk = dt > 0 ? 1 - Math.exp(-dt / 0.035) : 1;
  state.windX += (wxTarget - state.windX) * wk;
  state.windY += (wyTarget - state.windY) * wk;
  if (Math.abs(state.windX) < 0.001) state.windX = 0;
  if (Math.abs(state.windY) < 0.001) state.windY = 0;
  const nonZero = state.windX !== 0 || state.windY !== 0;
  setPhysicsWind?.(state.windX, state.windY);
  state.active = nonZero;
}
