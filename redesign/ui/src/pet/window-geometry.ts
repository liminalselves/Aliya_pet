/** 桌面与 Android 悬浮窗几何布局、容量刷新、拖动收尾、吸附动画与位置重置。 */

import type { AndroidShell, PlatformKind } from '../platform';
import type { PetSettings } from '../settings';
import type { PinballBounds, PinballPhysics } from '../pinball';
import type { BoxRect } from './hit-mask';
import {
  clampRestoredStagePosition,
  computeAndroidSnapTarget,
  snapAxis,
  type StaticBounds,
} from './geometry';

type TauriWindow = import('@tauri-apps/api/window').Window;
type TauriWindowMod = typeof import('@tauri-apps/api/window');
type TauriCoreMod = typeof import('@tauri-apps/api/core');
type Monitor = import('@tauri-apps/api/window').Monitor;

export interface WindowGeometryHost {
  readonly platform: PlatformKind;
  readonly wrapWindow: boolean;
  readonly tauriWindow: TauriWindow | null;
  readonly settings: PetSettings;
  readonly modelReady: boolean;
  readonly modelBoundsH: number;
  readonly modelBoundsAspect: number;
  readonly chatViewOpen: boolean;
  readonly hasNativeBubble: boolean;
  readonly pinball: PinballPhysics | undefined;
  readonly dragging: boolean;
  readonly nativeDragging: boolean;
  readonly deskCapacityReady: boolean;
  readonly hasDeskScale: boolean;
  readonly dpr: number;
  readonly snapZonePx: number;
  readonly windowMarginRatio: number;
  readonly renderMarginRatio: number;
  readonly wrapBubbleBand: number;

  winPhysX: number;
  winPhysY: number;
  scaleFactor: number;
  metricsSynced: boolean;
  originCssX: number;
  originCssY: number;
  contentScaleCss: number;
  appliedRectX: number;
  appliedRectY: number;
  appliedRectW: number;
  appliedRectH: number;
  rectInited: boolean;
  rectDirty: boolean;
  screenW: number;
  screenH: number;
  snapAnimToken: number;
  snapAnimation: Animation | null;
  nativeSnapping: boolean;
  androidPinballActive: boolean;
  pinballBoundsCss: PinballBounds | null;
  scaleTween: { from: number; to: number; start: number | null; settled: boolean } | null;
  windowSettingsRevision: number;
  windowSettingsTask: Promise<void>;
  windowGeometryPending: number;
  windowGeometryRevision: number;
  windowPositionRevision: number;
  windowPositionKind: 'move' | 'reset';
  windowResizeRecovery: ((publish?: boolean) => Promise<void>) | null;
  windowGeometryError: unknown;
  windowResizeRemainder: { x: number; y: number };
  windowMoveTask: Promise<void> | null;

  getAndroidShell(): AndroidShell | null;
  loadTauriWindow(): Promise<TauriWindowMod>;
  loadTauriCore(): Promise<TauriCoreMod>;
  saveSettings(s: PetSettings): void;
  getStaticBounds(): StaticBounds | null;
  baseWindowSize(): { baseW: number; baseH: number };
  scaleLimitsFrom(mon: Monitor | null, baseW: number, baseH: number): { minS: number; maxS: number } | null;
  updateDesktopScaleRange(mon: Monitor | null | undefined): void;
  stageRect(scale: number, winW: number, winH: number, unit: number, mirror?: boolean): BoxRect;
  physStageRect(size?: { width: number; height: number }): BoxRect;
  physPinballContentRect(size: { width: number; height: number }): BoxRect;
  windowFootOffset(size: { width: number; height: number }, mirror: boolean, chatOpen: boolean): { x: number; y: number };
  fixedWindowRect(): { x: number; y: number; w: number; h: number };
  scaleTweenValue(): number | null;
  originUnset(): boolean;
  refreshShellMetrics(): void;
  queueWindowGeometry(operation: () => Promise<void>, label: string): Promise<void>;
  setWindowPositionVerified(pos: import('@tauri-apps/api/window').PhysicalPosition): Promise<void>;
  rebaseWindowPosition(target: { x: number; y: number }, before: { x: number; y: number }, revision: number): void;
  submitWindowPos(): Promise<void>;
  persistDesktopPos(size?: { width: number; height: number }): void;
  persistWrapOrigin(x?: number, y?: number): void;
  syncChatAnchor(known?: { cssW: number; cssH: number }): void;
  refreshDesktopCapacity(): void;
  cancelSnapAnimation(): void;
  showSnapHint(edges: string[]): void;
  sampleReleaseVelocity(vx: number, vy: number, lastMoveMs: number): { vx: number; vy: number; speed: number };
  computeReleaseInertia(vx: number, vy: number, lastMoveMs: number): { dxCss: number; dyCss: number; durMs: number };
  willLaunchPinball(vx: number, vy: number): boolean;
  startPinballDesktop(xCss: number, yCss: number, vxCss: number, vyCss: number, sf: number, bounds: PinballBounds): void;
  startPinballAndroid(vxCss: number, vyCss: number): boolean;
  readonly dragVelX: number;
  readonly dragVelY: number;
  readonly dragLastMoveMs: number;
}

/**
 * Windows 外窗几何一步落定：尺寸 = 显示器允许的最大比例的自然窗口（固定容量），脚底锚定。
 * 舞台脚底与外窗脚底重合，锚定外窗脚底即锚定角色。restoredPosition 是保存的舞台左上角。
 */
export async function applyDesktopGeometry(
  host: WindowGeometryHost,
  s: PetSettings,
  revision: number,
  positionRevision: number,
  restoredPosition: { x: number; y: number } | null,
  opts: { force?: boolean } = {}
): Promise<void> {
  const win = host.tauriWindow;
  if (!win) return;
  // force：容量刷新按当前设置执行，不因期间新的设置输入作废。
  const stale = () => !opts.force && revision !== host.windowSettingsRevision;
  if (stale()) return;
  const m = await host.loadTauriWindow();
  // 尺寸上限由显示器逻辑工作区推导；启动恢复位置若已完全落在所有已连接显示器之外则拉回主屏工作区。
  let mon: Monitor | null = null;
  let primary: Monitor | null = null;
  let monitors: Monitor[] = [];
  try {
    mon = (await m.currentMonitor()) ?? (typeof m.primaryMonitor === 'function' ? await m.primaryMonitor() : null);
    if (restoredPosition) {
      let monitorsLoaded = true;
      if (typeof m.availableMonitors === 'function') {
        try {
          monitors = await m.availableMonitors();
        } catch {
          // 枚举全部显示器异常时不能退回仅校验主屏，否则会误伤并覆盖合法副屏存档。
          monitors = [];
          monitorsLoaded = false;
        }
      }
      if (typeof m.primaryMonitor === 'function') {
        primary = await m.primaryMonitor().catch((): Monitor | null => null);
      }
      if (monitorsLoaded && monitors.length === 0 && (primary ?? mon)) {
        monitors = [(primary ?? mon)!];
      }
    }
  } catch {
    mon = null;
  }
  host.updateDesktopScaleRange(mon);
  const { baseW, baseH } = host.baseWindowSize();
  const limits = host.scaleLimitsFrom(mon, baseW, baseH);
  const scale = limits ? limits.maxS : s.scale;
  if (stale()) return;
  const chatOpen = host.chatViewOpen;
  const roomW = mon ? mon.workArea.size.width / mon.scaleFactor : 1000;
  const roomH = mon ? mon.workArea.size.height / mon.scaleFactor : 900;
  const width = chatOpen ? Math.min(roomW, Math.max(680, baseW * scale)) : baseW * scale;
  const height = chatOpen ? Math.min(roomH, Math.max(560, Math.min(760, baseH * scale))) : baseH * scale;
  document.body.classList.toggle('chat-mobile', chatOpen && width < 580);
  // 用实际客户区的物理尺寸计算脚底，不能把窗口底边当作角色脚底。
  const beforePos = await win.outerPosition();
  const beforeSize = await win.innerSize();
  if (stale()) return;
  // 前后补偿使用同一变换状态，不能混入等待期间新请求的镜像或布局。
  const mirror = s.mirror;
  const toWorkArea = (item: Monitor | null | undefined) => item?.workArea
    ? {
        x: item.workArea.position.x,
        y: item.workArea.position.y,
        width: item.workArea.size.width,
        height: item.workArea.size.height,
        scaleFactor: item.scaleFactor,
      }
    : null;
  const workAreas = monitors.map(toWorkArea).filter((wa): wa is NonNullable<typeof wa> => wa !== null);
  const fallbackWorkArea = toWorkArea(primary ?? mon ?? monitors[0]);
  // 保存的是舞台左上角：换算到给定外窗尺寸下的外窗左上角；若所有显示器均不可见则钳回主屏。
  const restoredWindow = (size: { width: number; height: number }, sf: number) => {
    if (!restoredPosition) return null;
    const r = host.stageRect(s.scale, size.width, size.height, sf, mirror);
    const safe = clampRestoredStagePosition({
      x: restoredPosition.x,
      y: restoredPosition.y,
      width: r.width,
      height: r.height,
      scaleFactor: sf,
      renderMarginRatio: host.renderMarginRatio,
      workAreas,
      fallback: fallbackWorkArea,
    });
    return { x: Math.round(safe.x) - Math.round(r.left), y: Math.round(safe.y) - Math.round(r.top) };
  };
  const beforeFoot = host.windowFootOffset(beforeSize, mirror, chatOpen);
  const anchor = {
    x: beforePos.x + beforeFoot.x + host.windowResizeRemainder.x,
    y: beforePos.y + beforeFoot.y + host.windowResizeRemainder.y,
  };
  // 在调用前登记补偿：Promise 拒绝不代表原生尺寸没有改变。
  host.windowResizeRecovery = async (publish = true) => {
    const afterSize = await win.innerSize();
    const sf = await win.scaleFactor();
    const afterFoot = host.windowFootOffset(afterSize, mirror, chatOpen);
    const target = restoredWindow(afterSize, sf) ?? {
      x: Math.round(anchor.x - afterFoot.x),
      y: Math.round(anchor.y - afterFoot.y),
    };
    const current = await win.outerPosition();
    if (current.x !== target.x || current.y !== target.y) {
      await host.setWindowPositionVerified(new m.PhysicalPosition(target.x, target.y));
    }
    host.windowResizeRemainder = restoredPosition
      ? { x: 0, y: 0 }
      : { x: anchor.x - target.x - afterFoot.x, y: anchor.y - target.y - afterFoot.y };
    host.rebaseWindowPosition(target, beforePos, positionRevision);
    host.scaleFactor = sf;
    host.metricsSynced = true;
    host.windowResizeRecovery = null;
    host.windowGeometryError = null;
    if (publish && positionRevision === (host.windowPositionRevision ?? 0) && !host.dragging && !stale()) {
      host.persistDesktopPos(afterSize);
    }
    if (publish) host.syncChatAnchor({ cssW: afterSize.width / sf, cssH: afterSize.height / sf });
  };
  // 预测缩放后的物理尺寸，位置与尺寸同一次原生调用落定（脚底不先跳再拉回）；
  // 系统若钳制了尺寸，下面的补偿按实测尺寸再校正一次位置。
  const sf = await win.scaleFactor();
  const predicted = { width: Math.max(1, Math.round(width * sf)), height: Math.max(1, Math.round(height * sf)) };
  const predictedFoot = host.windowFootOffset(predicted, mirror, chatOpen);
  const target = restoredWindow(predicted, sf) ?? {
    x: Math.round(anchor.x - predictedFoot.x),
    y: Math.round(anchor.y - predictedFoot.y),
  };
  try {
    const { invoke } = await host.loadTauriCore();
    await invoke('set_pet_bounds', { x: target.x, y: target.y, w: predicted.width, h: predicted.height });
  } catch (error) {
    await host.windowResizeRecovery();
    throw error;
  }
  await host.windowResizeRecovery();
}

/** 原生尺寸交接：先隐藏页面内容再改几何，等视口换成新尺寸后再多等一帧显示。 */
export async function withHiddenPage(
  win: TauriWindow | null,
  operation: () => Promise<void>
): Promise<void> {
  const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  const style = document.body.style;
  style.visibility = 'hidden';
  try {
    await frame();
    await operation();
    if (!win) return;
    const [size, sf] = await Promise.all([win.innerSize(), win.scaleFactor()]);
    for (let i = 0; i < 20 && Math.abs(window.innerHeight - size.height / sf) > 1; i++) await frame();
    await frame();
  } finally {
    style.visibility = '';
  }
}

/** 换显示器后外窗容量不符：隐藏页面再改原生几何，新尺寸画好后再显示（只在拖动结束时发生）。 */
export function refreshDesktopCapacity(host: WindowGeometryHost): void {
  if (!host.deskCapacityReady || host.hasDeskScale || !host.modelReady) return;
  void host.queueWindowGeometry(async () => {
    const win = host.tauriWindow;
    if (!win) return;
    const m = await host.loadTauriWindow();
    let mon: Monitor | null = null;
    try {
      mon = (await m.currentMonitor()) ?? (await m.primaryMonitor());
    } catch {
      mon = null;
    }
    host.updateDesktopScaleRange(mon);
    const { baseW, baseH } = host.baseWindowSize();
    const limits = host.scaleLimitsFrom(mon, baseW, baseH);
    if (!limits) return;
    const [size, sf] = await Promise.all([win.innerSize(), win.scaleFactor()]);
    if (Math.abs(size.height - baseH * limits.maxS * sf) <= 2) return;
    await withHiddenPage(win, () =>
      applyDesktopGeometry(host, host.settings, host.windowSettingsRevision, host.windowPositionRevision ?? 0, null, {
        force: true,
      })
    );
  }, 'Failed to refresh pet window capacity');
}

/** Android 窗口设置同步：钳制缩放、原点脚底补偿、补间初始化与旋转后贴边恢复。 */
export function applyWindowSettingsAndroid(
  host: WindowGeometryHost,
  s: PetSettings,
  restoreWindow: boolean,
  displayChanged = false
): void {
  const shell = host.getAndroidShell();
  if (!shell) return;
  // 必须在刷新屏幕尺寸与缩放前判断贴边；旋转后旧屏边可能落在新屏幕中央。
  const b = displayChanged && s.snapEdges ? host.getStaticBounds() : null;
  const wasSnapped = !!b && host.screenW > 0 && host.screenH > 0 && Math.min(
    Math.abs(host.originCssX + b.minX * host.contentScaleCss),
    Math.abs(host.screenW - host.originCssX - b.maxX * host.contentScaleCss),
    Math.abs(host.originCssY - b.maxY * host.contentScaleCss),
    Math.abs(host.screenH - host.originCssY + b.minY * host.contentScaleCss)
  ) <= 1; // 容忍原生窗口坐标取整。
  host.refreshShellMetrics();
  const baseH = 675 * host.windowMarginRatio;
  const baseW = baseH * (host.modelReady ? host.modelBoundsAspect : 512 / 768);
  let scale = s.scale;
  if (host.screenW > 0 && host.screenH > 0) {
    const minS = Math.max(56 / baseW, 72 / baseH);
    const bubbleBand = host.hasNativeBubble ? 0 : host.wrapBubbleBand;
    const maxS = Math.max(minS, Math.min(host.screenW / baseW, (host.screenH - bubbleBand) / baseH));
    scale = Math.min(Math.max(scale, minS), maxS);
  }
  if (host.wrapWindow) {
    // 原点补偿以上次落定的比例为准（原点只对它成立）；补间起点取当前显示比例（中途再改不跳）。
    const previousScale = host.contentScaleCss;
    const shownScale = host.scaleTweenValue() ?? previousScale;
    if (s.scale !== scale) {
      host.settings.scale = scale;
      host.saveSettings(host.settings);
    }
    // 贴合模式：尺寸直接驱动内容渲染比例，画布在帧循环内跟随窗口
    host.contentScaleCss = (baseH * scale) / host.renderMarginRatio / (host.modelBoundsH || 1);
    if (restoreWindow && !host.originUnset()) {
      host.originCssX = s.posX as number;
      host.originCssY = s.posY as number;
    }
    if (!restoreWindow && host.rectInited) {
      const bounds = host.getStaticBounds();
      // 脚底（静态包围盒底边中点）屏幕位置不变：x 也要补，否则补间结束会横跳 cx·Δs。
      if (bounds) {
        const delta = host.contentScaleCss - previousScale;
        host.originCssX -= ((bounds.minX + bounds.maxX) / 2) * delta;
        host.originCssY += bounds.minY * delta;
      }
      host.persistWrapOrigin();
      // 画内从当前显示比例补间到新比例（以脚底为锚）；外窗按两端较大者一次给足，
      // 缩小时播完再收窗（见 _fixedWindowRect），全程只重配两次窗口表面。
      if (
        shownScale > 0 && Math.abs(host.contentScaleCss / shownScale - 1) > 0.005 &&
        !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      ) {
        host.scaleTween = { from: shownScale, to: host.contentScaleCss, start: performance.now(), settled: true };
      } else {
        host.scaleTween = null;
      }
    }
    if (displayChanged) host.cancelSnapAnimation();
    host.rectInited = false;
    if (host.modelReady && s.snapEdges) onDragFinishedAndroid(host, wasSnapped);
    return;
  }
  // App 内全屏：无窗口操作
  void restoreWindow;
}

/** 位置重置：双端统一移回主屏幕中央。 */
export function resetPetPosition(host: WindowGeometryHost): void {
  host.cancelSnapAnimation();
  if (host.platform === 'android') {
    const shell = host.getAndroidShell();
    if (!shell) return;
    host.refreshShellMetrics();
    let m: { screenW: number; screenH: number; winW: number; winH: number };
    try {
      m = JSON.parse(shell.getMetrics());
    } catch {
      return; // 壳没返回可用尺寸：保持当前位置，不抛错中断调用方
    }
    if (host.wrapWindow) {
      // 贴合模式：原点居中即可，窗口矩形下帧自动跟随
      const x = m.screenW / 2;
      const y = m.screenH * 0.45;
      host.originCssX = x;
      host.originCssY = y;
      host.rectDirty = true;
      host.settings.posX = x;
      host.settings.posY = y;
      host.saveSettings(host.settings);
      shell.setPref('petX', String(Math.round(x)));
      shell.setPref('petY', String(Math.round(y)));
      return;
    }
    const x = Math.round(m.screenW / 2);
    const y = Math.round(m.screenH * 0.45);
    host.settings.posX = x;
    host.settings.posY = y;
    host.saveSettings(host.settings);
    shell.setPref('petX', String(x));
    shell.setPref('petY', String(y));
    return;
  }
  const win = host.tauriWindow;
  if (!win) return;
  const revision = (host.windowPositionRevision = (host.windowPositionRevision ?? 0) + 1);
  host.windowPositionKind = 'reset';
  host.queueWindowGeometry(async () => {
    const m = await host.loadTauriWindow();
    if (revision !== host.windowPositionRevision) return;
    const mon = (await m.currentMonitor()) ?? (await m.primaryMonitor());
    if (!mon || revision !== host.windowPositionRevision) return;
    const size = await win.outerSize();
    const before = await win.outerPosition();
    if (revision !== host.windowPositionRevision) return;
    const r = host.physStageRect(size);
    const target = {
      x: mon.workArea.position.x + Math.round((mon.workArea.size.width - r.width) / 2 - r.left),
      y: mon.workArea.position.y + Math.round((mon.workArea.size.height - r.height) / 2 - r.top),
    };
    await host.setWindowPositionVerified(new m.PhysicalPosition(target.x, target.y));
    host.windowResizeRemainder = { x: 0, y: 0 };
    host.rebaseWindowPosition(target, before, revision);
    if (revision === host.windowPositionRevision) host.persistDesktopPos();
    host.syncChatAnchor();
  }, 'Failed to reset pet position');
}

/** 原生动画引擎负责时间线和缓动；窗口不是 DOM 元素，逐帧仅桥接位置。 */
export async function animateSnap(
  host: WindowGeometryHost,
  update: (progress: number) => void | Promise<void>,
  durMs = 220
): Promise<boolean> {
  const token = host.snapAnimToken;
  const style = getComputedStyle(document.documentElement);
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    await update(1);
    return token === host.snapAnimToken;
  }
  const effect = new KeyframeEffect(null, null, {
    duration: durMs,
    easing: style.getPropertyValue('--al-ease').trim(),
    fill: 'both',
  });
  const animation = new Animation(effect, document.timeline);
  host.snapAnimation = animation;
  animation.play();
  try {
    while (token === host.snapAnimToken) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      if (token !== host.snapAnimToken) return false;
      const progress = effect.getComputedTiming().progress ?? 0;
      // 等待这一帧实际提交，避免 IPC 积压把动画合并成一次瞬移。
      await update(progress);
      if (progress === 1) return token === host.snapAnimToken;
    }
    return false;
  } finally {
    animation.cancel();
    if (host.snapAnimation === animation) host.snapAnimation = null;
  }
}

export async function animateWindowToPhys(
  host: WindowGeometryHost,
  tx: number,
  ty: number,
  durMs = 220
): Promise<void> {
  const sx = host.winPhysX;
  const sy = host.winPhysY;
  const completed = await animateSnap(host, async progress => {
    host.winPhysX = Math.round(sx + (tx - sx) * progress);
    host.winPhysY = Math.round(sy + (ty - sy) * progress);
    await host.submitWindowPos();
  }, durMs);
  if (completed) host.syncChatAnchor();
}

export function animateOriginTo(host: WindowGeometryHost, tx: number, ty: number, durMs = 220): void {
  host.cancelSnapAnimation();
  const shell = host.getAndroidShell();
  if (
    shell?.animateWindowTo && host.rectInited && !host.scaleTween &&
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    // 原生动画按屏幕刷新率逐帧 updateViewLayout，不经 JS 帧循环（省电模式 15fps 下也平滑）。
    // 原点与已应用矩形同步改到终点：角色在窗口内相对静止，只有窗口平移。
    const dx = tx - host.originCssX;
    const dy = ty - host.originCssY;
    host.originCssX = tx;
    host.originCssY = ty;
    host.appliedRectX = Math.round(host.appliedRectX + dx);
    host.appliedRectY = Math.round(host.appliedRectY + dy);
    host.nativeSnapping = true;
    shell.animateWindowTo(host.appliedRectX, host.appliedRectY, durMs);
    return;
  }
  const sx = host.originCssX;
  const sy = host.originCssY;
  void animateSnap(host, progress => {
    host.originCssX = sx + (tx - sx) * progress;
    host.originCssY = sy + (ty - sy) * progress;
    host.rectDirty = true;
  }, durMs).then(() => {
    // 被打断时 originCssX/Y 停在中途值，同样以实际位置落盘（贴边开始时存的是终点）。
    host.persistWrapOrigin();
  }).catch(() => {});
}

/** Android 拖动结束：惯性滑行 + 贴边吸附（缓动归位）+ 位置持久化。 */
export function onDragFinishedAndroid(
  host: WindowGeometryHost,
  forceNearestEdge = false,
  inertia?: { dxCss: number; dyCss: number; durMs: number },
  pinballVel?: { vx: number; vy: number }
): void {
  const shell = host.getAndroidShell();
  if (!shell) return;
  // App 内全屏模式没有可移动的窗口：不吸附、不持久化
  if (!host.wrapWindow) return;
  if (pinballVel && host.pinball && host.pinball.canLaunch(pinballVel.vx, pinballVel.vy)) {
    host.cancelSnapAnimation();
    host.refreshShellMetrics();
    if (host.startPinballAndroid(pinballVel.vx, pinballVel.vy)) return;
  }
  let tx = host.originCssX + (inertia?.dxCss ?? 0);
  let ty = host.originCssY + (inertia?.dyCss ?? 0);
  if (host.settings.snapEdges) {
    host.refreshShellMetrics();
    const snapped = computeAndroidSnapTarget({
      tx,
      ty,
      bounds: host.getStaticBounds(),
      contentScaleCss: host.contentScaleCss,
      screenW: host.screenW,
      screenH: host.screenH,
      snapZonePx: host.snapZonePx,
      forceNearestEdge,
    });
    tx = snapped.tx;
    ty = snapped.ty;
  }
  if (tx !== host.originCssX || ty !== host.originCssY) {
    const hasInertia = !!inertia && (inertia.dxCss !== 0 || inertia.dyCss !== 0);
    const durMs = hasInertia ? inertia.durMs : 220;
    // 松手即保存终点：紧接着双击进入 App 会销毁悬浮窗，动画末帧回调可能不再交付。
    host.persistWrapOrigin(tx, ty);
    animateOriginTo(host, tx, ty, durMs);
    return;
  }
  host.persistWrapOrigin();
}

/** 松手后执行弹球发射或惯性滑行与贴边。 */
export function onDragFinished(
  host: WindowGeometryHost,
  allowInertia = false,
  presetInertia?: { dxCss: number; dyCss: number; durMs: number },
  presetVel?: { vx: number; vy: number }
): void {
  const vel = allowInertia
    ? (presetVel ?? host.sampleReleaseVelocity(host.dragVelX, host.dragVelY, host.dragLastMoveMs))
    : { vx: 0, vy: 0, speed: 0 };
  const wantsPinball = allowInertia && host.willLaunchPinball(vel.vx, vel.vy);
  const inertia = presetInertia ?? (allowInertia && !wantsPinball
    ? host.computeReleaseInertia(host.dragVelX, host.dragVelY, host.dragLastMoveMs)
    : { dxCss: 0, dyCss: 0, durMs: 220 });
  if (host.platform === 'android') {
    onDragFinishedAndroid(host, false, inertia, wantsPinball ? vel : undefined);
    return;
  }
  const win = host.tauriWindow;
  if (!win) return;
  host.cancelSnapAnimation();
  const token = host.snapAnimToken;
  const pendingMove = host.windowMoveTask;
  host.loadTauriWindow()
    .then(async (m) => {
      await pendingMove;
      await host.windowSettingsTask;
      const geometryRevision = host.windowGeometryRevision ?? 0;
      const current = () =>
        token === host.snapAnimToken &&
        geometryRevision === (host.windowGeometryRevision ?? 0) &&
        !host.windowGeometryPending &&
        !host.windowResizeRecovery &&
        !host.windowGeometryError;
      if (!current()) return;
      const pos = await win.outerPosition();
      if (!current()) return;
      host.winPhysX = pos.x;
      host.winPhysY = pos.y;
      if (wantsPinball && host.pinball) {
        const [mon, size] = await Promise.all([
          m.currentMonitor().then(r => r ?? m.primaryMonitor()),
          win.outerSize(),
        ]);
        if (!current()) return;
        host.updateDesktopScaleRange(mon);
        const sf = mon?.scaleFactor || host.scaleFactor || 1;
        const r = host.physPinballContentRect(size);
        const bounds: PinballBounds = mon
          ? {
              minX: (mon.workArea.position.x - Math.round(r.left)) / sf,
              maxX: (mon.workArea.position.x + mon.workArea.size.width - Math.round(r.left + r.width)) / sf,
              minY: (mon.workArea.position.y - Math.round(r.top)) / sf,
              maxY: (mon.workArea.position.y + mon.workArea.size.height - Math.round(r.top + r.height)) / sf,
            }
          : {
              minX: pos.x / sf - 600,
              maxX: pos.x / sf + 600,
              minY: pos.y / sf - 400,
              maxY: pos.y / sf + 400,
            };
        host.startPinballDesktop(pos.x / sf, pos.y / sf, vel.vx, vel.vy, sf, bounds);
        return;
      }
      const hasInertia = inertia.dxCss !== 0 || inertia.dyCss !== 0;
      let sf = host.scaleFactor || 1;
      let tx = pos.x;
      let ty = pos.y;
      const edges: string[] = [];
      if (host.settings.snapEdges) {
        const [mon, size] = await Promise.all([m.currentMonitor(), win.outerSize()]);
        if (!current()) return;
        if (mon) {
          sf = mon.scaleFactor || sf;
          tx += Math.round(inertia.dxCss * sf);
          ty += Math.round(inertia.dyCss * sf);
          // 贴边按可见舞台算，透明外窗可以越出工作区。
          const r = host.physStageRect(size);
          const zone = Math.round(host.snapZonePx * sf);
          const left = mon.workArea.position.x - Math.round(r.left);
          const top = mon.workArea.position.y - Math.round(r.top);
          const right = mon.workArea.position.x + mon.workArea.size.width - Math.round(r.left + r.width);
          const bottom = mon.workArea.position.y + mon.workArea.size.height - Math.round(r.top + r.height);
          const sx = snapAxis(tx, left, right, zone);
          const sy = snapAxis(ty, top, bottom, zone);
          tx = sx.v;
          ty = sy.v;
          if (sx.edge) edges.push(sx.edge === 'min' ? 'left' : 'right');
          if (sy.edge) edges.push(sy.edge === 'min' ? 'top' : 'bottom');
        } else {
          tx += Math.round(inertia.dxCss * sf);
          ty += Math.round(inertia.dyCss * sf);
        }
      } else {
        tx += Math.round(inertia.dxCss * sf);
        ty += Math.round(inertia.dyCss * sf);
      }
      if (tx !== pos.x || ty !== pos.y) {
        await animateWindowToPhys(host, tx, ty, hasInertia ? Math.max(220, inertia.durMs) : 220);
        if (token !== host.snapAnimToken) return;
      }
      host.showSnapHint(edges);
      if (token !== host.snapAnimToken || host.windowGeometryPending) return;
      host.persistDesktopPos();
      // 拖到另一块显示器后按新显示器重新开足容量（唯一一次需要隐藏交接的场景）。
      host.refreshDesktopCapacity();
    })
    .catch(error => {
      console.warn('Failed to finish pet drag', error);
    });
}

/** 把固定窗口矩形同步给 Android 悬浮窗壳。 */
export function syncWrapWindow(host: WindowGeometryHost): void {
  if (host.nativeDragging) return; // 原生拖动期间窗口由壳独占
  const shell = host.getAndroidShell();
  if (!shell) return;
  const bouncing = host.pinball?.bouncing === true;
  const hadNativePinball = host.androidPinballActive;
  if (host.rectInited && !host.rectDirty && bouncing === hadNativePinball) return;
  host.rectDirty = false;

  const r = host.fixedWindowRect();
  const dpr = bouncing ? (host.dpr || 1) : 1;
  const L = Math.round(r.x * dpr) / dpr;
  const T = Math.round(r.y * dpr) / dpr;
  const W = Math.max(8, Math.round(r.w));
  const H = Math.max(8, Math.round(r.h));

  if (typeof shell.syncPinballFrame === 'function') {
    if (bouncing) {
      host.androidPinballActive = true;
      const pb = host.pinball!;
      const b = host.pinballBoundsCss;
      const offX = r.x - pb.x;
      const offY = r.y - pb.y;
      const minL = b ? b.minX + offX : L;
      const maxL = b ? b.maxX + offX : L;
      const minT = b ? b.minY + offY : T;
      const maxT = b ? b.maxY + offY : T;
      shell.syncPinballFrame(true, L, T, W, H, pb.vx, pb.vy, minL, maxL, minT, maxT);
      host.appliedRectX = L;
      host.appliedRectY = T;
      host.appliedRectW = W;
      host.appliedRectH = H;
      host.rectInited = true;
      return;
    }
    if (hadNativePinball) {
      host.androidPinballActive = false;
      shell.syncPinballFrame(false, L, T, W, H, 0, 0, L, L, T, T);
      host.appliedRectX = L;
      host.appliedRectY = T;
      host.appliedRectW = W;
      host.appliedRectH = H;
      host.rectInited = true;
      return;
    }
  }

  if (
    host.rectInited &&
    L === host.appliedRectX &&
    T === host.appliedRectY &&
    W === host.appliedRectW &&
    H === host.appliedRectH
  ) {
    return;
  }
  shell.setWindowRect?.(L, T, W, H);
  host.appliedRectX = L;
  host.appliedRectY = T;
  host.appliedRectW = W;
  host.appliedRectH = H;
  host.rectInited = true;
}
