/** 像素穿透命中掩码采样、打包发送与几何变更跟踪控制器。 */

import type { AndroidShell, PlatformKind } from '../platform';
import {
  clipRect,
  packHitMaskBitsBase64,
  sampleAlphaMask,
  unionRect,
  type BoxRect,
} from './hit-mask';

export interface HitMaskHost {
  readonly platform: PlatformKind;
  readonly wrapWindow: boolean;
  readonly cols: number;
  readonly alphaThreshold: number;
  readonly canvas: HTMLCanvasElement;
  readonly mirror: boolean;
  readonly modelReady: boolean;
  readonly shadersReady?: boolean;
  readonly skipSampling: boolean;
  readonly interactionBusy: boolean;
  readonly actionPlaying?: boolean;
  readonly catEarTransitioning?: boolean;
  readonly scaleTweening?: boolean;
  readonly fullClickThrough?: boolean;
  readonly catEarsVisible?: boolean;
  readonly winPhysX: number;
  readonly winPhysY: number;
  readonly scaleFactor: number;
  readonly chatLauncher: HTMLElement | null;
  readonly shellSyncNotice: HTMLElement | null;
  getAndroidShell(): AndroidShell | null;
  isPointerInteracting(): boolean;
  readCanvasRect(): BoxRect;
  readChatLauncherRect?(): [number, number, number, number] | null;
  getExtraHitRects(): BoxRect[];

  hitMaskCanvas: HTMLCanvasElement | null;
  hitMaskCtx: CanvasRenderingContext2D | null;
  hitMaskData: Uint8Array;
  hitMaskScratch: Uint8Array;
  hitMaskVersion: number;
  hitMaskCols?: number;
  hitMaskRows: number;
  hitMaskLastMs: number;
  hitMaskSentMs: number;
  hitMaskEmptyMs?: number | null;
  hitMaskPendingRest?: boolean;
  hitMaskGeometry: string;
  hitMaskRect: BoxRect;
  hitMaskInteracting: boolean;
  readonly hitMaskSend: ((args: Record<string, unknown>) => void) | null;
}

/** Android 悬浮窗目标单格宽度（CSS px）：在保留触控轮廓精度的同时避免小窗过采样。 */
const ANDROID_CELL_CSS_PX = 3;
const ANDROID_MIN_COLS = 32;
/** Android 悬浮窗采到全透明空帧后的重试退避间隔（ms），防止上下文丢失等异常态高频空转回读。 */
const ANDROID_EMPTY_RETRY_MS = 100;

/** 构造 Windows 壳的位打包掩码发送器：剪影未变时 0 字节心跳。 */
export function createTauriHitMaskSender(
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
): (args: Record<string, unknown>) => void {
  let lastSentVersion = -1;
  let lastSentCols = 0;
  let lastSentRows = 0;
  return (args) => {
    const raw = args.data;
    const version = typeof args.maskVersion === 'number' ? args.maskVersion : -1;
    const cols = typeof args.cols === 'number' ? args.cols : 0;
    const rows = typeof args.rows === 'number' ? args.rows : 0;
    const sameMask = version > 0 && version === lastSentVersion
      && cols === lastSentCols && rows === lastSentRows;
    const payload: Record<string, unknown> = { ...args };
    delete payload.maskVersion;
    if (sameMask) {
      delete payload.cols;
      delete payload.rows;
      delete payload.data;
    } else if (raw instanceof Uint8Array) {
      delete payload.data;
      payload.dataBits = packHitMaskBitsBase64(raw);
      if (version > 0) {
        lastSentVersion = version;
        lastSentCols = cols;
        lastSentRows = rows;
      }
    }
    invoke('update_hit_mask', payload).catch(() => {
      // 单次上报失败时清掉版本号缓存，确保后续心跳重传完整剪影而非永久跳过。
      lastSentVersion = -1;
    });
  };
}

/** 独立 UI 命中边界：不读取人物像素，也不受人物透明度或穿透状态影响。 */
export function computeChatLauncherRect(launcher: HTMLElement | null): [number, number, number, number] | null {
  if (!launcher || launcher.hidden || window.innerWidth <= 0 || window.innerHeight <= 0) return null;
  const r = launcher.getBoundingClientRect();
  return r.width > 0 && r.height > 0
    ? [r.left / window.innerWidth, r.top / window.innerHeight, r.width / window.innerWidth, r.height / window.innerHeight]
    : null;
}

function resolveChatLauncherRect(host: HitMaskHost): [number, number, number, number] | null {
  return host.readChatLauncherRect ? host.readChatLauncherRect() : computeChatLauncherRect(host.chatLauncher);
}

export function buildHitMaskGeometryKey(
  host: HitMaskHost,
  launcherRect: [number, number, number, number] | null = resolveChatLauncherRect(host),
): string {
  const r = host.hitMaskRect ?? { left: 0, top: 0, width: 0, height: 0 };
  // 启动提示出现/移除、镜像或猫耳开关也改变可点区域，计入几何键即可立即重采样，不等低频采样周期。
  return [
    Math.round(host.winPhysX),
    Math.round(host.winPhysY),
    window.innerWidth,
    window.innerHeight,
    host.scaleFactor,
    r.left,
    r.top,
    r.width,
    r.height,
    host.shellSyncNotice ? 1 : 0,
    host.mirror ? 1 : 0,
    host.catEarsVisible === false ? 0 : 1,
    ...(launcherRect ?? []),
  ].join(':');
}

function buildAndroidHitMaskKey(
  host: HitMaskHost,
  region: BoxRect,
  canvasRect: BoxRect,
  extra: BoxRect[],
  launcherRect: [number, number, number, number] | null,
): string {
  const parts: Array<number | string> = [
    region.width,
    region.height,
    host.scaleFactor,
    canvasRect.left,
    canvasRect.top,
    canvasRect.width,
    canvasRect.height,
    host.shellSyncNotice ? 1 : 0,
    host.mirror ? 1 : 0,
    host.catEarsVisible === false ? 0 : 1,
    extra.length,
  ];
  for (const r of extra) {
    parts.push(r.left, r.top, r.width, r.height);
  }
  if (launcherRect) parts.push(...launcherRect);
  return parts.join(':');
}

function resolveAndroidCols(maxCols: number, regionWidth: number): number {
  const clampedMax = Math.max(1, maxCols);
  const minCols = Math.min(ANDROID_MIN_COLS, clampedMax);
  return Math.max(minCols, Math.min(clampedMax, Math.round(regionWidth / ANDROID_CELL_CSS_PX)));
}

function sampleHitMaskGrid(
  host: HitMaskHost,
  rect: BoxRect,
  extra: BoxRect[],
  region: BoxRect,
  cols: number,
): { cols: number; rows: number; scratch: Uint8Array; samePixels: boolean; opaqueCount: number } | null {
  const rows = Math.max(1, Math.round((cols * region.height) / Math.max(1, region.width)));
  if (!host.hitMaskCanvas) {
    host.hitMaskCanvas = document.createElement('canvas');
    host.hitMaskCtx = host.hitMaskCanvas.getContext('2d', {
      willReadFrequently: true,
    });
  }
  if (host.hitMaskCanvas.width !== cols || host.hitMaskCanvas.height !== rows) {
    host.hitMaskCanvas.width = cols;
    host.hitMaskCanvas.height = rows;
  }
  const ctx = host.hitMaskCtx;
  if (!ctx) return null;
  ctx.clearRect(0, 0, cols, rows);
  const sx = cols / Math.max(1, region.width);
  const sy = rows / Math.max(1, region.height);
  ctx.save();
  ctx.translate((rect.left - region.left) * sx, (rect.top - region.top) * sy);
  if (host.mirror) {
    ctx.translate(rect.width * sx, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(host.canvas, 0, 0, rect.width * sx, rect.height * sy);
  ctx.restore();
  // 对话面板、输入框、聊天按钮可点击；其余透明区域继续穿透。
  ctx.fillStyle = '#fff';
  for (const r of extra) {
    ctx.fillRect(
      Math.floor((r.left - region.left) * sx),
      Math.floor((r.top - region.top) * sy),
      Math.ceil(r.width * sx) + 1,
      Math.ceil(r.height * sy) + 1
    );
  }
  const img = ctx.getImageData(0, 0, cols, rows).data;
  const total = cols * rows;
  const { scratch, samePixels, opaqueCount } = sampleAlphaMask(
    img,
    total,
    host.alphaThreshold,
    host.hitMaskData,
    host.hitMaskRows,
    rows,
    host.hitMaskScratch
  );
  return { cols, rows, scratch, samePixels, opaqueCount };
}

/** 只重发缓存掩码，不在输入回调读取/改写渲染缓冲。 */
export function publishHitMask(
  host: HitMaskHost,
  precomputedLauncherRect?: [number, number, number, number] | null,
): void {
  if (host.platform !== 'tauri' || !host.hitMaskSend || !host.hitMaskData.length) return;
  const launcherRect = precomputedLauncherRect !== undefined
    ? precomputedLauncherRect
    : resolveChatLauncherRect(host);
  host.hitMaskInteracting = host.isPointerInteracting();
  host.hitMaskGeometry = buildHitMaskGeometryKey(host, launcherRect);
  host.hitMaskSentMs = performance.now();
  const rect = host.hitMaskRect;
  host.hitMaskSend({
    cols: host.cols,
    rows: host.hitMaskRows,
    data: host.hitMaskData,
    maskVersion: host.hitMaskVersion ?? 0,
    interacting: host.hitMaskInteracting,
    // 与真实 Alpha 掩码共用通信；完全穿透仅放行聊天按钮，不放行人物。
    launcherRect,
    winX: Math.round(host.winPhysX),
    winY: Math.round(host.winPhysY),
    winW: Math.round(window.innerWidth * host.scaleFactor),
    winH: Math.round(window.innerHeight * host.scaleFactor),
    // 掩码区域（相对客户区左上角的物理 px）；区域外壳侧一律穿透。
    ...(rect ? {
      regionX: Math.round(rect.left * host.scaleFactor),
      regionY: Math.round(rect.top * host.scaleFactor),
      regionW: Math.round(rect.width * host.scaleFactor),
      regionH: Math.round(rect.height * host.scaleFactor),
    } : {}),
  });
}

/** 把渲染 alpha 缩成占用掩码发给壳命中层（Windows 变化/心跳上报；Android 悬浮窗仅结构变化时采样）。 */
export function maybeSendHitMask(host: HitMaskHost, canvasRect?: BoxRect): void {
  const androidWrap = host.platform === 'android' && host.wrapWindow;
  if (!host.hitMaskSend && !androidWrap) return;
  if (!host.modelReady) return;
  // 拖动或弹球飞行中窗口几何每帧变化，跳过 GPU→CPU 回读，避免卡顿。
  if (host.skipSampling) return;
  const interacting = host.isPointerInteracting();
  const launcherRect = resolveChatLauncherRect(host);
  const now = performance.now();

  if (androidWrap) {
    // 着色器尚未完成异步加载与编译时 drawModel 会输出全透明空帧，直接跳过回读，
    // 防止把空掩码锁进缓存并清空原生 TouchableRegion 导致无法拖动/点击人物。
    if (host.shadersReady === false) return;
    // Android 悬浮窗 TouchableRegion 为窗口本地坐标，拖动/弹球自动随窗移动；
    // 自动动作、呼吸与点击互动对整体触控轮廓偏移极小，且 Chromium WebView 任意 GPU→CPU 回读
    // 都会在切换其他 App 时引发同步 IPC 停顿，因此仅在首帧与结构性变化（尺寸/布局/镜像/猫耳/额外命中区）时采样。
    const rect = canvasRect ?? host.readCanvasRect();
    const extra = host.getExtraHitRects();
    const region = { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    const androidKey = buildAndroidHitMaskKey(host, region, rect, extra, launcherRect);
    const hasMask = host.hitMaskData.length > 0 && host.hitMaskRows > 0;
    const geometryChanged = androidKey !== host.hitMaskGeometry;

    // 完全穿透开启且无额外命中区时，原生壳直接下发空 TouchableRegion，跳过回读；
    // 不覆写 hitMaskGeometry，确保穿透期间若改了镜像/缩放/猫耳，关闭穿透后立刻补采。
    if (host.fullClickThrough && hasMask && extra.length === 0) {
      return;
    }

    const earTransitioning = Boolean(host.catEarTransitioning);
    const scaleTweening = Boolean(host.scaleTweening);
    const poseTransient = Boolean(
      host.actionPlaying || host.interactionBusy || interacting || earTransitioning || scaleTweening
    );

    // 猫耳淡入淡出与缩放补间期间先等过渡完成再采一次，避免锁死半透明或旧尺寸轮廓。
    if (earTransitioning || scaleTweening) {
      host.hitMaskPendingRest = true;
      if (hasMask && !geometryChanged) return;
    }

    const flushPendingRest = Boolean(host.hitMaskPendingRest) && !poseTransient;
    if (hasMask && !geometryChanged && !flushPendingRest) {
      return;
    }

    const emptyAt = host.hitMaskEmptyMs;
    if (emptyAt != null && now - emptyAt < ANDROID_EMPTY_RETRY_MS) {
      return;
    }

    const cols = resolveAndroidCols(host.cols, region.width);
    const sampled = sampleHitMaskGrid(host, rect, extra, region, cols);
    if (!sampled) return;
    const { rows, scratch, samePixels, opaqueCount } = sampled;
    if (opaqueCount === 0) {
      // 悬浮窗贴合人物居中渲染，正常帧必有角色像素；采到全 0 说明尚未实际绘制完成，
      // 不覆盖既有有效剪影也不锁死几何键，短退避后自动补采。
      host.hitMaskScratch = scratch;
      host.hitMaskLastMs = now;
      host.hitMaskEmptyMs = now;
      return;
    }
    host.hitMaskEmptyMs = null;
    // 结构性变化发生在动作/淡变中途时，先立刻采一次保底，等回到静止态再补采一次干净静息轮廓。
    host.hitMaskPendingRest = poseTransient;
    host.hitMaskLastMs = now;
    host.hitMaskRect = region;
    host.hitMaskCols = cols;
    host.hitMaskRows = rows;
    host.hitMaskInteracting = interacting;
    host.hitMaskGeometry = androidKey;
    if (samePixels && host.hitMaskSentMs > 0) {
      host.hitMaskScratch = scratch;
      return;
    }
    if (!samePixels) {
      const prev = host.hitMaskData;
      host.hitMaskData = scratch;
      host.hitMaskScratch = prev;
      host.hitMaskVersion = (host.hitMaskVersion ?? 0) + 1;
    } else {
      host.hitMaskScratch = scratch;
    }
    host.hitMaskSentMs = now > 0 ? now : 1;
    // Android 悬浮窗：API 33+ 在输入分发前按整窗掩码裁剪可触摸区域。
    host.getAndroidShell()?.setHitMask(cols, rows, host.hitMaskData.join(''));
    return;
  }

  const geometry = buildHitMaskGeometryKey(host, launcherRect);
  // 采样要把 WebGL 画布读回 CPU（drawImage+getImageData 会等 GPU 完成本帧）：
  // 互动中 120ms 一次保证跟手，静置时 250ms 一次（待机只有呼吸与动作的细微轮廓变化）。
  const interval = interacting || host.interactionBusy ? 120 : 250;
  if (
    now - host.hitMaskLastMs < interval &&
    interacting === host.hitMaskInteracting &&
    geometry === host.hitMaskGeometry
  ) {
    return;
  }
  host.hitMaskLastMs = now;

  // Windows 携带区域矩形，只采样舞台 ∪ 聊天入口 ∪ 提示，避免大外窗降低精度。
  const rect = canvasRect ?? host.readCanvasRect();
  const extra = host.getExtraHitRects();
  const region = clipRect(unionRect([rect, ...extra]), window.innerWidth, window.innerHeight);
  host.hitMaskRect = region;
  const nextGeometry = buildHitMaskGeometryKey(host, launcherRect);
  const cols = host.cols;
  const sampled = sampleHitMaskGrid(host, rect, extra, region, cols);
  if (!sampled) return;
  const { rows, scratch, samePixels } = sampled;
  if (
    interacting === host.hitMaskInteracting &&
    samePixels &&
    nextGeometry === host.hitMaskGeometry &&
    now - host.hitMaskSentMs < 1000
  ) {
    host.hitMaskScratch = scratch;
    return; // Windows 仍需在原生 1.5s TTL 前刷新；相同剪影不能吞掉几何变化。
  }
  if (!samePixels) {
    const prev = host.hitMaskData;
    host.hitMaskData = scratch;
    host.hitMaskScratch = prev;
    host.hitMaskVersion = (host.hitMaskVersion ?? 0) + 1;
  } else {
    host.hitMaskScratch = scratch;
  }
  host.hitMaskCols = cols;
  host.hitMaskRows = rows;
  host.hitMaskInteracting = interacting;
  host.hitMaskGeometry = nextGeometry;
  publishHitMask(host, launcherRect);
}
