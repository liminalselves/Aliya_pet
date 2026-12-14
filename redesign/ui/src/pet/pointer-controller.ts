/** 桌宠指针输入接线、坐标反解、拖动仲裁与键盘快捷键控制器。 */

import type { AndroidShell, PlatformKind } from '../platform';
import type { PointerContext } from '../interaction/petting-recognizer';
import type { InteractionService } from '../interaction/interaction';
import type { HitAreas } from '../interaction/hit-areas';
import type { BehaviorService } from '../behavior';
import type { LiftPose } from '../lift-pose';
import type { DialogueBubble } from '../dialogue/bubble';
import type { PetSettings } from '../settings';

export interface PointerHost {
  readonly platform: PlatformKind;
  readonly isEmbed: boolean;
  readonly wrapWindow: boolean;
  readonly canvas: HTMLCanvasElement;
  readonly modelReady: boolean;
  readonly modelBoundsW: number;
  readonly modelBoundsH: number;
  readonly modelBoundsAspect: number;
  readonly fullClickThrough: boolean;
  readonly chatViewOpen: boolean;
  readonly settings: PetSettings;
  readonly hitAreas: HitAreas;
  readonly interaction: InteractionService | null;
  readonly behavior: BehaviorService | null;
  readonly lift: LiftPose | undefined;
  readonly bubble: DialogueBubble | null;
  readonly hitMaskHasData: boolean;
  readonly windowMarginRatio: number;
  readonly dragThresholdPx: number;
  readonly touchTapTolerancePx: number;
  readonly interactiveCursorAreas: ReadonlySet<string>;

  activePointerId: number | null;
  leftDown: boolean;
  dragCandidate: boolean;
  dragging: boolean;
  nativeDragging: boolean;
  touchPetting: boolean;
  touchTapCandidate: boolean;
  touchClickCandidateActive: boolean;
  touchClickCandidate: boolean;
  pinballCaughtPointerId: number | null;
  downScreenX: number;
  downScreenY: number;
  downClientX: number;
  downClientY: number;
  lastScreenX: number;
  lastScreenY: number;
  lastMoveEventMs: number;
  dragVelX: number;
  dragVelY: number;
  dragLastMoveMs: number;
  hoverCursor: string;
  liftPivot: { x: number; y: number } | null;

  readonly contentScaleCss: number;
  readonly originCssX: number;
  readonly originCssY: number;
  readonly appliedRectX: number;
  readonly appliedRectY: number;

  getAndroidShell(): AndroidShell | null;
  hotkeyFromEvent(e: KeyboardEvent): string;
  getViewportTransform(): { scale: number; originX: number; originY: number };
  activity(): void;
  isOnCharacter(e: PointerEvent): boolean;
  maskOpaqueAt(e: PointerEvent): boolean;
  capturePinballCatch(): unknown;
  cancelSnapAnimation(): void;
  publishHitMask(): void;
  syncWindowMetrics(): void;
  modelPointAt(clientX: number, clientY: number): { x: number; y: number } | null;
  moveWindowBy(dx: number, dy: number): void;
  sampleReleaseVelocity(vx: number, vy: number, lastMoveMs: number): { vx: number; vy: number; speed: number };
  willLaunchPinball(vx: number, vy: number): boolean;
  onDragFinished(
    allowInertia?: boolean,
    presetInertia?: { dxCss: number; dyCss: number; durMs: number },
    presetVel?: { vx: number; vy: number }
  ): void;
  resetDragState(): void;
  cancelInteraction(): void;
  setPinballMode(enabled: boolean): void;
}

/** 贴合模式：窗口 CSS 坐标 → 桌面参考布局的归一化坐标。 */
export function wrapToRefNorm(host: PointerHost, xCss: number, yCss: number): { nx: number; ny: number } {
  const s = host.contentScaleCss;
  const originInWinX = host.originCssX - host.appliedRectX;
  const originInWinY = host.originCssY - host.appliedRectY;
  const mx = (xCss - originInWinX) / s;
  const my = (originInWinY - yCss) / s; // 模型 Y 轴朝上
  const refH = 675 * host.windowMarginRatio * host.settings.scale;
  const refW = refH * (host.modelReady ? host.modelBoundsAspect : 0.64);
  return {
    nx: 0.5 + (mx * s) / refW,
    ny: 0.5 - (my * s) / refH,
  };
}

/** 事件坐标 → 归一化坐标（贴合模式走参考布局换算）。 */
export function eventNorm(host: PointerHost, e: PointerEvent): { nx: number; ny: number } {
  const rect = host.canvas.getBoundingClientRect();
  const rw = rect.width || 1;
  const rh = rect.height || 1;
  if (host.wrapWindow && host.modelReady) {
    return wrapToRefNorm(host, e.clientX - rect.left, e.clientY - rect.top);
  }
  if ((host.chatViewOpen || (host.platform === 'android' && !host.wrapWindow)) && host.modelReady) {
    const h = Math.min(rh, rw / host.modelBoundsAspect);
    const w = h * host.modelBoundsAspect;
    return {
      nx: Math.min(1, Math.max(0, (e.clientX - rect.left - (rw - w) / 2) / w)),
      ny: Math.min(1, Math.max(0, (e.clientY - rect.top - (rh - h) / 2) / h)),
    };
  }
  return {
    nx: Math.min(Math.max((e.clientX - rect.left) / rw, 0), 1),
    ny: Math.min(Math.max((e.clientY - rect.top) / rh, 0), 1),
  };
}

/** 点击/抚摸使用模型参考坐标；注视仍使用原来的视口坐标。 */
export function hitEventNorm(host: PointerHost, e: PointerEvent): { nx: number; ny: number } {
  if (!host.modelReady) return eventNorm(host, e);
  const rect = host.canvas.getBoundingClientRect();
  const { scale, originX, originY } = host.getViewportTransform();
  // 先到真实 backing-store 像素，包含 DPR 与 canvas 尺寸取整，再反解渲染变换。
  const px = (e.clientX - rect.left) * host.canvas.width / rect.width;
  const py = (e.clientY - rect.top) * host.canvas.height / rect.height;
  const screenOriginX = host.settings.mirror ? host.canvas.width - originX : originX;
  const referenceScale = scale * host.hitAreas.referenceRenderMargin;
  return {
    // 保留屏幕左右方向，镜像只由 HitAreas 消除一次；贴合模式的非居中原点也同步翻转。
    nx: 0.5 + (px - screenOriginX) / (referenceScale * host.modelBoundsW),
    ny: 0.5 + (py - originY) / (referenceScale * host.modelBoundsH),
  };
}

export function updatePointerLook(host: PointerHost, e: PointerEvent): void {
  if (host.platform === 'tauri' && e.pointerType === 'mouse') return;
  const n = eventNorm(host, e);
  host.behavior?.updateLookTarget(n.nx, n.ny, e.type === 'pointerdown' && e.pointerType === 'touch');
}

/** 构造互动上下文（模型参考坐标 + CSS 像素 + 真实事件间隔）。 */
export function buildPointerContext(host: PointerHost, e: PointerEvent, isSecondary: boolean): PointerContext {
  const rect = host.canvas.getBoundingClientRect();
  const now = performance.now();
  const dt =
    host.lastMoveEventMs > 0
      ? Math.min(Math.max((now - host.lastMoveEventMs) / 1000, 0.001), 0.2)
      : 0.016;
  host.lastMoveEventMs = now;
  const n = hitEventNorm(host, e);
  return {
    normX: n.nx,
    normY: n.ny,
    pxX: e.clientX - rect.left,
    pxY: e.clientY - rect.top,
    dtSeconds: dt,
    leftPressed: host.leftDown,
    isSecondary,
    pointerType: e.pointerType,
  };
}

/** 注册画布与窗口指针/键盘事件监听，完成抚摸、点击、拖动与弹球手势仲裁。 */
export function wirePointerEvents(host: PointerHost): void {
  if (host.isEmbed) {
    // 嵌入网页：鼠标在舞台内（含人物外的空白）移动时看过去；舞台外的位置由父页面转发
    // （坐标已换算到本页 client 坐标），鼠标离开整个页面时回正。
    document.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'mouse' && host.activePointerId == null) updatePointerLook(host, e);
    });
    window.addEventListener('message', (e) => {
      if (e.source !== window.parent || e.data?.source !== 'aliya-pet-host' || host.activePointerId != null) return;
      if (e.data.type === 'look' && Number.isFinite(e.data.x) && Number.isFinite(e.data.y)) {
        updatePointerLook(host, { clientX: e.data.x, clientY: e.data.y, pointerType: 'mouse' } as PointerEvent);
      } else if (e.data.type === 'leave') {
        host.behavior?.clearLookTarget();
      }
    });
  }
  const canvas = host.canvas;

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('pointerdown', (e) => {
    if (host.fullClickThrough || !e.isPrimary || (e.button !== 0 && e.button !== 2) || host.activePointerId != null) return;
    host.activity();
    // 按下即设置一次目标：短触摸不依赖 move；透明区仍只更新视线、不接管互动。
    updatePointerLook(host, e);
    // 只认角色本体：命中椭圆是语义分区（头/脸/耳…），轮廓外的透明区（头顶、发梢间隙）
    // 不能接管点击/抚摸/拖动。按渲染画布的真实 alpha 判定，跟随任意缩放、镜像与动作姿态。
    if (!host.isOnCharacter(e)) return;
    const caughtPinball = !!host.capturePinballCatch();
    host.cancelSnapAnimation();
    host.pinballCaughtPointerId = caughtPinball ? e.pointerId : null;
    host.activePointerId = e.pointerId;
    // 立即锁住已接受的指针流，不能等下一次渲染采样才通知原生壳。
    host.publishHitMask();
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // 合成事件/非常规指针没有 active pointer，捕获失败不影响交互
    }
    const n0 = hitEventNorm(host, e);
    const isSecondary =
      e.button === 2 ||
      // 嵌入网页：左键按住头部也是抚摸（网页上右键不直观，且整页没有窗口可拖）
      (host.isEmbed && e.button === 0 && host.hitAreas.isInHeadPetZone(n0.nx, n0.ny)) ||
      // 触摸端没有右键：按下头部抚摸区视为抚摸手势起点，
      // 其余区域的单指按住保留给拖动窗口
      (e.pointerType === 'touch' &&
        e.button === 0 &&
        host.hitAreas.isInHeadPetZone(n0.nx, n0.ny));
    const ctx = buildPointerContext(host, e, isSecondary);
    host.touchPetting = (e.pointerType === 'touch' || host.isEmbed) && isSecondary && e.button === 0;
    host.touchTapCandidate = host.touchPetting;
    host.downScreenX = e.screenX;
    host.downClientX = e.clientX;
    host.downClientY = e.clientY;
    host.downScreenY = e.screenY;
    if (isSecondary) {
      // 右键/触摸头部：只走抚摸，永不触发拖动/点击
      // 声明互动手势：悬浮窗壳不得把这次手势抢成拖动
      if (host.wrapWindow) host.getAndroidShell()?.setInteracting(true);
      host.interaction?.onPointerDown(ctx);
      return;
    }
    if (e.button !== 0) return;

    host.leftDown = true;
    const handled = host.interaction?.onPointerDown(ctx) ?? false;
    if (host.wrapWindow && handled) host.getAndroidShell()?.setInteracting(true);
    if (!handled) {
      // 左键未被互动接管：进入拖动候选（嵌入网页没有窗口可拖，按普通点击处理）
      host.dragCandidate = true;
      host.touchClickCandidateActive = host.platform === 'android' && e.pointerType === 'touch';
      host.touchClickCandidate = host.touchClickCandidateActive;
      if (host.isEmbed) return;
      host.dragging = false;
      host.downScreenX = host.lastScreenX = e.screenX;
      host.downScreenY = host.lastScreenY = e.screenY;
      host.syncWindowMetrics();
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!e.isPrimary || (host.activePointerId != null && e.pointerId !== host.activePointerId)) return;
    if (host.touchPetting && Math.hypot(e.screenX - host.downScreenX, e.screenY - host.downScreenY) >= host.touchTapTolerancePx) {
      host.touchTapCandidate = false;
    }
    if (host.touchClickCandidate && Math.hypot(e.screenX - host.downScreenX, e.screenY - host.downScreenY) >= host.touchTapTolerancePx) {
      host.touchClickCandidate = false;
    }
    const ctx = buildPointerContext(host, e, (e.buttons & 2) !== 0);
    const handled = host.interaction?.onPointerMove(ctx) ?? false;
    updatePointerLook(host, e);
    if (!host.dragging && !host.leftDown && e.pointerType === 'mouse' && host.modelReady) {
      const opaque = host.hitMaskHasData ? host.maskOpaqueAt(e) : host.hitAreas.hitAreaAt(ctx.normX, ctx.normY) !== null;
      let nextCursor = '';
      if (opaque) {
        const area = host.hitAreas.hitAreaAt(ctx.normX, ctx.normY);
        nextCursor = area && host.interactiveCursorAreas.has(area) ? 'pointer' : 'grab';
      }
      if (nextCursor !== host.hoverCursor) {
        host.hoverCursor = nextCursor;
        if (canvas?.style) canvas.style.cursor = nextCursor;
      }
    }

    // Android 的触摸拖动只由原生壳接管（主界面不可拖）；前端不把短促位移当拖动。
    if (host.dragCandidate && host.leftDown && !handled && !host.isEmbed && !host.touchClickCandidateActive) {
      const wasDragging = host.dragging;
      if (!host.dragging) {
        const dx = e.screenX - host.downScreenX;
        const dy = e.screenY - host.downScreenY;
        if (Math.sqrt(dx * dx + dy * dy) >= host.dragThresholdPx) {
          host.dragging = true;
          host.dragVelX = 0;
          host.dragVelY = 0;
          host.dragLastMoveMs = performance.now();
          host.liftPivot = host.modelPointAt(host.downClientX, host.downClientY);
          host.hoverCursor = 'grabbing';
          canvas.style.cursor = 'grabbing';
          host.interaction?.dragReaction.beginDrag();
          host.interaction?.beginHold();
          if (host.behavior) host.behavior.isDragging = true;
        }
      }
      if (host.dragging) {
        const dx = e.screenX - host.lastScreenX;
        const dy = e.screenY - host.lastScreenY;
        if (wasDragging) {
          const nowMove = performance.now();
          const moveDt = Math.max(0.001, Math.min(0.1, (nowMove - host.dragLastMoveMs) / 1000));
          host.dragLastMoveMs = nowMove;
          const alpha = 1 - Math.exp(-moveDt / 0.035);
          host.dragVelX += (dx / moveDt - host.dragVelX) * alpha;
          host.dragVelY += (dy / moveDt - host.dragVelY) * alpha;
          if (host.settings?.pinballMode) {
            host.interaction?.dragReaction.onDragMove?.(Math.hypot(host.dragVelX, host.dragVelY));
          } else {
            const shake = host.interaction?.dragReaction.onDragMotion?.(host.dragVelX, host.dragVelY, moveDt);
            if (shake?.shakeTriggered) host.interaction?.onDragShake?.();
          }
          host.interaction?.updateHoldVelocity(host.dragVelX, host.dragVelY);
          host.lift?.setVelocity(host.dragVelX, host.dragVelY);
        }
        if (!host.wrapWindow) {
          // 贴合模式：拖动由壳侧原生接管（OnTouchListener 直移窗口）
          host.moveWindowBy(dx, dy);
        }
      }
    }
    host.lastScreenX = e.screenX;
    host.lastScreenY = e.screenY;
  });

  canvas.addEventListener('pointerup', (e) => {
    if (!e.isPrimary || (host.activePointerId != null && e.pointerId !== host.activePointerId)) return;
    host.activity();
    // 保留 UP 携带的最终有效触点；拖动接管时不恢复跟随，静止仍由行为层五秒释放。
    if (e.pointerType === 'touch' && !host.dragging && !host.nativeDragging) updatePointerLook(host, e);
    const viaPetting = e.button === 2 || host.touchPetting;
    const touchTap = host.touchPetting && host.touchTapCandidate && host.interaction?.petting.state === 'pressed';
    const suppressSpeak = host.pinballCaughtPointerId === e.pointerId;
    host.pinballCaughtPointerId = null;
    const ctx = buildPointerContext(host, e, viaPetting);
    const handled = host.interaction?.onPointerUp(ctx) ?? false;
    if (host.wrapWindow) host.getAndroidShell()?.setInteracting(false);
    host.touchPetting = false;
    if (touchTap) {
      host.interaction?.petting.exitPettingMode('modeChanged');
      host.interaction?.onClick(ctx, false, suppressSpeak ? { suppressSpeak: true } : undefined);
    }

    if (e.button === 0 && !viaPetting) {
      if (host.dragging) {
        // 拖动结束：快速拖动反应链（endDrag + 睁大眼 + 台词）+ 松手惯性滑行/弹球发射
        const vel = host.sampleReleaseVelocity(host.dragVelX, host.dragVelY, host.dragLastMoveMs);
        const wantsPinball = host.willLaunchPinball(vel.vx, vel.vy);
        host.interaction?.onClick(ctx, true, wantsPinball ? { pinballLaunch: true } : undefined);
        host.onDragFinished(true, undefined, vel);
      } else if (host.dragCandidate && !handled && (!host.touchClickCandidateActive || host.touchClickCandidate)) {
        // 普通单击（Android 触摸：位移在轻点容差内才算）
        host.interaction?.onClick(ctx, false, suppressSpeak ? { suppressSpeak: true } : undefined);
      }
      host.resetDragState();
    }
    host.activePointerId = null;
    host.touchTapCandidate = false;
    host.publishHitMask();
  });

  canvas.addEventListener('pointercancel', (e) => {
    if (e?.pointerId != null && host.activePointerId != null && e.pointerId !== host.activePointerId) return;
    // 原生壳已接管拖动：beginNativeDrag 补发的 ACTION_CANCEL 若晚于 onNativeDragStart 到达，不能冲掉拎起状态。
    if (host.nativeDragging) return;
    // 触摸流被系统/下层窗口截断：按拖动结束处理（保存位置 + 吸附）
    // （贴合模式拖动由壳接管，壳在 UP/CANCEL 回传总位移，这里不重复收尾）
    if (host.dragging && !host.wrapWindow) host.onDragFinished();
    host.behavior?.clearLookTarget();
    host.cancelInteraction();
    if (host.wrapWindow) host.getAndroidShell()?.setInteracting(false);
    host.resetDragState();
  });

  canvas.addEventListener('lostpointercapture', (e) => {
    if (e?.pointerId != null && host.activePointerId != null && e.pointerId !== host.activePointerId) return;
    if (host.nativeDragging) return;
    if (
      host.activePointerId == null && !host.leftDown && !host.touchPetting &&
      !['pressed', 'petting'].includes(host.interaction?.petting.state ?? '')
    ) {
      return;
    }
    if (host.dragging && !host.wrapWindow) host.onDragFinished();
    host.behavior?.clearLookTarget();
    host.cancelInteraction();
    if (host.wrapWindow) host.getAndroidShell()?.setInteracting(false);
    host.resetDragState();
  });

  canvas.addEventListener('pointerleave', (e) => {
    // 触摸抬起也会产生 leave，并非鼠标移出；最后触点交给行为层定时平滑释放。
    if (e.pointerType === 'mouse') {
      host.hoverCursor = '';
      if (!host.dragging && canvas?.style) canvas.style.cursor = '';
      if (host.platform !== 'tauri' && !host.leftDown) host.behavior?.clearLookTarget();
    }
  });

  window.addEventListener('blur', () => {
    if (host.dragging && !host.wrapWindow) host.onDragFinished();
    host.cancelInteraction();
    if (host.wrapWindow) host.getAndroidShell()?.setInteracting(false);
    host.resetDragState();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (host.dragging && !host.wrapWindow) host.onDragFinished();
      host.cancelInteraction();
      host.resetDragState();
      if (host.wrapWindow) host.getAndroidShell()?.setInteracting(false);
      host.bubble?.cancel();
      return;
    }
    // 桌面壳由 RegisterHotKey 处理全局热键；非桌面壳或预览环境由页面捕获快捷键切换弹球模式。
    if (host.platform !== 'tauri' && !e.repeat && !e.isComposing && host.settings.pinballModeHotkey) {
      if (host.hotkeyFromEvent(e) === host.settings.pinballModeHotkey) {
        e.preventDefault();
        host.setPinballMode(!host.settings.pinballMode);
      }
    }
  });
}
