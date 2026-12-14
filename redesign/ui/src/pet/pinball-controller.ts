/** 弹球模式运行期控制：桌面/安卓发射、碰撞反馈、帧推进、窗口提交与触底压扁变换。 */

import type { AndroidShell } from '../platform';
import type {
  PinballBounceEvent,
  PinballBounds,
  PinballCatchScore,
  PinballPhysics,
} from '../pinball';
import type { StaticBounds } from './geometry';

export interface PinballRuntimeHost {
  readonly pinball: PinballPhysics | undefined;
  readonly wrapWindow: boolean;
  readonly nativeDragging: boolean;
  readonly dragging: boolean;
  readonly rectInited: boolean;
  readonly appliedRectX: number;
  readonly appliedRectY: number;
  readonly appliedRectW: number;
  readonly appliedRectH: number;
  readonly scaleFactor: number;
  readonly settingsScale: number;
  readonly hasDeskScale: boolean;
  readonly hasScaleTween: boolean;
  readonly modelReady: boolean;

  winPhysX: number;
  winPhysY: number;
  originCssX: number;
  originCssY: number;
  rectDirty: boolean;
  boostUntil: number;

  pinballScaleFactor: number;
  pinballSyncing: boolean;
  pinballNeedsSync: boolean;
  pinballSubmittedX: number;
  pinballSubmittedY: number;
  pinballSimMs: number;
  pinballLastBounceFeedbackMs: number;
  androidPinballActive: boolean;
  pinballBoundsCss: PinballBounds | null;
  lastPinballCatch: PinballCatchScore | null;

  getAndroidShell(): AndroidShell | null;
  getFixedWindowRect(): { x: number; y: number; w: number; h: number };
  isReduceMotion(): boolean;
  getStaticBounds(): StaticBounds | null;
  getShownSizeFactor(): number;
  getCurrentScaleRange(): { minS: number; maxS: number };
  scaleToPercent(scale: number, minS: number, maxS: number): number;
  computeCatchScore(speed: number, sizeScale: number, bounceCount: number, displayPercent: number): PinballCatchScore;
  showCatchHud(result: PinballCatchScore): void;
  activity(): void;
  triggerPartImpulse(part: 'hair_bounce' | 'ponytail' | 'tie', strength: number): void;
  expressForReaction(name: string): void;
  submitWindowPos(): Promise<void>;
  persistDesktopPos(): void;
  syncChatAnchor(): void;
  refreshDesktopCapacity(): void;
  persistWrapOrigin(x?: number, y?: number): void;
  syncWrapWindow(): void;
  kickImmediateFrame(): void;
}

export function stopAndroidPinballSync(host: PinballRuntimeHost): void {
  if (!host.androidPinballActive) return;
  host.androidPinballActive = false;
  const r = !host.nativeDragging && host.wrapWindow && host.rectInited
    ? host.getFixedWindowRect()
    : null;
  const x = r ? Math.round(r.x) : host.appliedRectX;
  const y = r ? Math.round(r.y) : host.appliedRectY;
  const w = host.nativeDragging ? 0 : (r ? Math.max(8, Math.round(r.w)) : Math.max(8, host.appliedRectW));
  const h = host.nativeDragging ? 0 : (r ? Math.max(8, Math.round(r.h)) : Math.max(8, host.appliedRectH));
  host.getAndroidShell()?.syncPinballFrame?.(false, x, y, w, h, 0, 0, x, x, y, y);
}

export function cancelPinball(host: PinballRuntimeHost): void {
  host.pinball?.cancel();
  host.pinballBoundsCss = null;
  stopAndroidPinballSync(host);
  host.pinballSyncing = false;
  host.pinballNeedsSync = false;
  host.pinballSubmittedX = Number.NaN;
  host.pinballSubmittedY = Number.NaN;
  host.pinballSimMs = 0;
  host.pinballLastBounceFeedbackMs = -Infinity;
}

export function computePinballCatchSizeScale(host: PinballRuntimeHost): number {
  const fallback = host.settingsScale ?? 1;
  if (!host.modelReady) return fallback;
  const shown = host.getShownSizeFactor();
  if (
    !host.hasDeskScale && !host.hasScaleTween && Number.isFinite(host.settingsScale) &&
    Math.abs(shown - host.settingsScale) < 0.003
  ) {
    return host.settingsScale;
  }
  return shown;
}

export function capturePinballCatch(host: PinballRuntimeHost): PinballCatchScore | null {
  const pb = host.pinball;
  if (!pb?.bouncing) return null;
  const sizeScale = computePinballCatchSizeScale(host);
  const { minS, maxS } = host.getCurrentScaleRange();
  const displayPercent = host.scaleToPercent(sizeScale, minS, maxS);
  const result = host.computeCatchScore(pb.speed, sizeScale, pb.bounceCount, displayPercent);
  host.lastPinballCatch = result;
  host.showCatchHud(result);
  return result;
}

export function handlePinballBounce(host: PinballRuntimeHost, event: PinballBounceEvent): void {
  if (event.impactSpeed < 150) return;
  const now = host.pinballSimMs;
  if (now - host.pinballLastBounceFeedbackMs < 240) return;
  host.pinballLastBounceFeedbackMs = now;
  host.activity();

  const k = Math.min(1, Math.max(0.3, event.impactSpeed / 1100));
  if (event.wall === 'bottom') {
    // 轻快俏皮弹起感：不用沉重下压，给向上与侧向弹性晃动。
    host.triggerPartImpulse('hair_bounce', 0.55 * k);
    host.triggerPartImpulse('ponytail', 0.65 * k);
    host.triggerPartImpulse('tie', 0.45 * k);
  } else if (event.wall === 'top') {
    host.triggerPartImpulse('hair_bounce', 0.65 * k);
  } else {
    const dir = event.wall === 'left' ? -1 : 1;
    host.triggerPartImpulse('ponytail', dir * 0.75 * k);
    host.triggerPartImpulse('tie', dir * 0.55 * k);
  }

  if (event.wall === 'bottom' || event.count % 2 === 0) {
    host.expressForReaction('happy');
  } else {
    host.expressForReaction('surprised');
  }
}

export function flushPinballWindowPos(host: PinballRuntimeHost): void {
  const pb = host.pinball;
  if (!pb?.active) return;
  const rx = Math.round(host.winPhysX);
  const ry = Math.round(host.winPhysY);
  if (rx === host.pinballSubmittedX && ry === host.pinballSubmittedY) return;
  if (host.pinballSyncing) {
    host.pinballNeedsSync = true;
    return;
  }
  host.pinballSyncing = true;
  host.pinballNeedsSync = false;
  host.pinballSubmittedX = rx;
  host.pinballSubmittedY = ry;
  void host.submitWindowPos()
    .catch(() => {})
    .finally(() => {
      host.pinballSyncing = false;
      if (host.pinballNeedsSync && host.pinball?.active) {
        host.pinballNeedsSync = false;
        flushPinballWindowPos(host);
      }
    });
}

export function startPinballDesktop(
  host: PinballRuntimeHost,
  xCss: number,
  yCss: number,
  vxCss: number,
  vyCss: number,
  sf: number,
  bounds: PinballBounds
): void {
  if (!host.pinball) return;
  host.pinballScaleFactor = sf;
  host.pinballSyncing = false;
  host.pinballNeedsSync = false;
  host.pinballSubmittedX = Math.round(xCss * sf);
  host.pinballSubmittedY = Math.round(yCss * sf);
  host.pinballSimMs = 0;
  host.pinballLastBounceFeedbackMs = -Infinity;
  const launched = host.pinball.launch({
    x: xCss,
    y: yCss,
    vx: vxCss,
    vy: vyCss,
    bounds,
    onBounce: (ev) => handlePinballBounce(host, ev),
    onSettled: (sx, sy) => {
      host.winPhysX = Math.round(sx * host.pinballScaleFactor);
      host.winPhysY = Math.round(sy * host.pinballScaleFactor);
      host.pinballSyncing = false;
      host.pinballNeedsSync = false;
      void host.submitWindowPos()
        .then(() => {
          if (host.pinball?.active || host.dragging) return;
          host.persistDesktopPos();
          host.syncChatAnchor();
          host.refreshDesktopCapacity();
        })
        .catch(() => {});
    },
  });
  if (launched) {
    host.winPhysX = Math.round(host.pinball.x * sf);
    host.winPhysY = Math.round(host.pinball.y * sf);
    host.boostUntil = performance.now() + 400;
    host.kickImmediateFrame();
  }
}

export function startPinballAndroid(
  host: PinballRuntimeHost,
  vxCss: number,
  vyCss: number,
  screenW: number,
  screenH: number,
  contentScaleCss: number
): boolean {
  if (!host.pinball) return false;
  const b = host.getStaticBounds();
  const s = contentScaleCss;
  const bounds: PinballBounds = b && screenW > 0 && s > 0
    ? {
        minX: -b.minX * s,
        maxX: screenW - b.maxX * s,
        minY: b.maxY * s,
        maxY: screenH + b.minY * s,
      }
    : { minX: 0, maxX: Math.max(0, screenW), minY: 0, maxY: Math.max(0, screenH) };
  host.pinballSimMs = 0;
  host.pinballLastBounceFeedbackMs = -Infinity;
  const launched = host.pinball.launch({
    x: host.originCssX,
    y: host.originCssY,
    vx: vxCss,
    vy: vyCss,
    bounds,
    onBounce: (ev) => handlePinballBounce(host, ev),
    onSettled: (sx, sy) => {
      host.pinballBoundsCss = null;
      host.originCssX = sx;
      host.originCssY = sy;
      host.rectDirty = true;
      host.persistWrapOrigin(sx, sy);
    },
  });
  if (launched) {
    host.pinballBoundsCss = bounds;
    host.originCssX = host.pinball.x;
    host.originCssY = host.pinball.y;
    host.rectDirty = true;
    host.boostUntil = performance.now() + 400;
    host.syncWrapWindow();
    host.kickImmediateFrame();
  }
  return launched;
}

export function stepPinball(host: PinballRuntimeHost, dt: number): void {
  const pb = host.pinball;
  if (!pb) return;
  if (!pb.active) {
    pb.stepSquash(dt);
    return;
  }
  host.pinballSimMs = (host.pinballSimMs || 0) + Math.max(0, dt * 1000);
  const prevX = pb.x;
  const prevY = pb.y;
  pb.step(dt);
  if (!pb.active) return;
  if (pb.bouncing || pb.x !== prevX || pb.y !== prevY) {
    if (host.wrapWindow) {
      host.originCssX = pb.x;
      host.originCssY = pb.y;
      host.rectDirty = true;
    } else {
      const sf = host.pinballScaleFactor || host.scaleFactor || 1;
      host.winPhysX = pb.x * sf;
      host.winPhysY = pb.y * sf;
      flushPinballWindowPos(host);
    }
  }
}

/** 以静态脚底为支点的弹球触底压扁参数（保持脚底贴地不浮空）。 */
export function computePinballSquashTransform(
  pb: PinballPhysics | undefined,
  reduceMotion: boolean,
  bounds: StaticBounds | null,
  scale: number,
  originX: number,
  originY: number
): { sx: number; sy: number; footX: number; footY: number; originX: number; originY: number } | null {
  if (!pb?.squashActive || reduceMotion) return null;
  const { sx, sy } = pb.squashScale;
  if (sx === 1 && sy === 1) return null;
  const footX = bounds ? originX + ((bounds.minX + bounds.maxX) / 2) * scale : originX;
  const footY = bounds ? originY - bounds.minY * scale : originY;
  return {
    sx,
    sy,
    footX,
    footY,
    originX: footX + sx * (originX - footX),
    originY: footY + sy * (originY - footY),
  };
}
