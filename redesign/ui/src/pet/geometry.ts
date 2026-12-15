/** 桌宠窗口几何、脚底锚点、贴合外窗、边缘吸附与弹球惯性纯计算。 */

import type { BoxRect } from './hit-mask';

export interface StaticBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** 单轴屏幕贴边判定：越界必拉回，双边均在感应带内时贴向更近的一侧。 */
export function snapAxis(
  pos: number,
  min: number,
  max: number,
  zone: number
): { v: number; edge: 'min' | 'max' | null } {
  max = Math.max(min, max);
  const nearMin = pos <= min + zone;
  const nearMax = pos >= max - zone;
  if (nearMin && (!nearMax || Math.abs(pos - min) <= Math.abs(pos - max))) {
    return { v: min, edge: 'min' };
  }
  if (nearMax) return { v: max, edge: 'max' };
  return { v: pos, edge: null };
}

/** 采样松手速度并按停顿时间做指数衰减；减动效模式或超时一律归零。 */
export function computeReleaseVelocity(
  vxCss: number,
  vyCss: number,
  lastMoveMs: number,
  now: number,
  reduceMotion: boolean,
  staleLimitMs: number,
  staleTauMs: number
): { vx: number; vy: number; speed: number } {
  if (!Number.isFinite(vxCss) || !Number.isFinite(vyCss) || reduceMotion) {
    return { vx: 0, vy: 0, speed: 0 };
  }
  let decay = 1;
  if (lastMoveMs > 0) {
    const staleMs = Math.max(0, now - lastMoveMs);
    if (staleMs > staleLimitMs) return { vx: 0, vy: 0, speed: 0 };
    decay = Math.exp(-staleMs / staleTauMs);
  }
  const vx = vxCss * decay;
  const vy = vyCss * decay;
  return { vx, vy, speed: Math.hypot(vx, vy) };
}

/** 由松手速度计算惯性滑行位移与补间时长。 */
export function computeReleaseInertia(
  vel: { vx: number; vy: number; speed: number },
  minSpeed: number,
  maxDistCss: number,
  timeSec: number
): { dxCss: number; dyCss: number; durMs: number } {
  if (vel.speed < minSpeed) return { dxCss: 0, dyCss: 0, durMs: 220 };
  const dist = Math.min(maxDistCss, vel.speed * timeSec);
  const scale = dist / vel.speed;
  const durMs = Math.round(160 + Math.min(1, dist / maxDistCss) * 100);
  return { dxCss: vel.vx * scale, dyCss: vel.vy * scale, durMs };
}

/** 与 _render 相同的脚底锚点偏移公式；输入、输出均为同一像素单位。 */
export function computeWindowFootOffset(opts: {
  width: number;
  height: number;
  bounds: StaticBounds | null;
  boundsH: number;
  boundsAspect: number;
  renderMarginRatio: number;
  mirror: boolean;
  chatOpen: boolean;
}): { x: number; y: number } {
  const { width, height, bounds, boundsH, boundsAspect, renderMarginRatio, mirror, chatOpen } = opts;
  const fitH = chatOpen && boundsAspect > 0 ? Math.min(height, width / boundsAspect) : height;
  const scale = fitH / renderMarginRatio / (boundsH > 0 ? boundsH : 1);
  return {
    x: width / 2 + (bounds ? (bounds.minX + bounds.maxX) / 2 : 0) * scale * (mirror ? -1 : 1),
    y: height / 2 - (bounds?.minY ?? -0.5) * scale,
  };
}

/** 比例 scale 的舞台在外窗内的矩形：尺寸为自然窗口，脚底与外窗脚底重合。 */
export function computeStageRect(opts: {
  scale: number;
  baseW: number;
  baseH: number;
  winW: number;
  winH: number;
  unit: number;
  bounds: StaticBounds | null;
  boundsH: number;
  boundsAspect: number;
  renderMarginRatio: number;
  mirror: boolean;
}): BoxRect {
  const h = opts.baseH * opts.scale * opts.unit;
  if (!(h > 0) || h >= opts.winH) return { left: 0, top: 0, width: opts.winW, height: opts.winH };
  const w = opts.baseW * opts.scale * opts.unit;
  const win = computeWindowFootOffset({
    width: opts.winW,
    height: opts.winH,
    bounds: opts.bounds,
    boundsH: opts.boundsH,
    boundsAspect: opts.boundsAspect,
    renderMarginRatio: opts.renderMarginRatio,
    mirror: opts.mirror,
    chatOpen: false,
  });
  const stage = computeWindowFootOffset({
    width: w,
    height: h,
    bounds: opts.bounds,
    boundsH: opts.boundsH,
    boundsAspect: opts.boundsAspect,
    renderMarginRatio: opts.renderMarginRatio,
    mirror: opts.mirror,
    chatOpen: false,
  });
  return { left: win.x - stage.x, top: win.y - stage.y, width: w, height: h };
}

/** 桌面弹球碰撞边界：扣除舞台四周透明渲染余量，让角色脚底与轮廓贴齐工作区四壁。 */
export function computePhysPinballContentRect(opts: {
  stageRect: BoxRect;
  bounds: StaticBounds | null;
  boundsH: number;
  boundsAspect: number;
  renderMarginRatio: number;
  chatOpen: boolean;
  mirror: boolean;
}): BoxRect {
  const { stageRect: r, bounds: b, boundsH, boundsAspect, renderMarginRatio, chatOpen, mirror } = opts;
  if (!b || !(boundsH > 0) || !(r.height > 0)) return r;
  const fitH = chatOpen && boundsAspect > 0 ? Math.min(r.height, r.width / boundsAspect) : r.height;
  const s = fitH / renderMarginRatio / boundsH;
  const left = r.left + r.width / 2 + (mirror ? -b.maxX : b.minX) * s;
  const right = r.left + r.width / 2 + (mirror ? -b.minX : b.maxX) * s;
  const top = r.top + r.height / 2 - b.maxY * s;
  const bottom = r.top + r.height / 2 - b.minY * s;
  if (!(right > left) || !(bottom > top)) return r;
  return { left, top, width: right - left, height: bottom - top };
}

/** 固定悬浮窗矩形（CSS px，相对屏幕）；兼容独立原生气泡与旧壳 DOM 气泡带两套路径。 */
export function computeFixedWrapWindowRect(opts: {
  bounds: StaticBounds | null;
  contentScaleCss: number;
  tweenFrom: number | null;
  settingsScale: number;
  boundsAspect: number;
  originCssX: number;
  originCssY: number;
  hasNativeBubble: boolean;
  windowMarginRatio: number;
  renderMarginRatio: number;
  wrapPadX: number;
  wrapPadTop: number;
  wrapPadBottom: number;
  wrapBubbleBand: number;
}): { x: number; y: number; w: number; h: number } {
  const { bounds: b, contentScaleCss: s0, tweenFrom } = opts;
  // 缩放补间期间按起止两端较大的比例给窗口（脚底同锚，大窗包住小角色），不逐帧改窗。
  const s = tweenFrom != null && s0 > 0 ? Math.max(s0, tweenFrom) : s0;
  const k = s0 > 0 ? s / s0 : 1;
  const baseH = 675 * opts.windowMarginRatio * opts.settingsScale * k;
  const baseW = baseH * opts.boundsAspect;
  // 比例 s 下保持脚底不动的原点（模型 Y 轴朝上 → 屏幕坐标减）
  const originY = opts.originCssY + (b ? b.minY * (s - s0) : 0);
  const ccx = opts.originCssX + (b ? ((b.minX + b.maxX) / 2) * s0 : 0);
  if (opts.hasNativeBubble) {
    // 新壳气泡为独立浮层：按静态包围盒的非对称动作包络收紧外窗，
    // 既不裁剪任何动作/表情/拎起，又去掉头顶与脚底大量无效透明区域。
    const ratioW = 1 + 2 * opts.wrapPadX;
    const ratioH = 1 + opts.wrapPadTop + opts.wrapPadBottom;
    if (b && s > 0) {
      const charW = (b.maxX - b.minX) * s;
      const charH = (b.maxY - b.minY) * s;
      const headY = originY - b.maxY * s;
      const w = charW * ratioW;
      const h = charH * ratioH;
      return { x: ccx - w / 2, y: headY - charH * opts.wrapPadTop, w, h };
    }
    const w = baseW * (ratioW / opts.renderMarginRatio);
    const h = baseH * (ratioH / opts.renderMarginRatio);
    const ccy = originY - (b ? ((b.minY + b.maxY) / 2) * s : 0);
    return { x: ccx - w / 2, y: ccy - h / 2, w, h };
  }
  const topPadding = b && s > 0 ? Math.max(0, (baseH - (b.maxY - b.minY) * s) / 2) : 0;
  const band = Math.max(0, opts.wrapBubbleBand - topPadding);
  const ccy = originY - (b ? ((b.minY + b.maxY) / 2) * s : 0);
  const w = baseW;
  const h = baseH + band;
  return { x: ccx - w / 2, y: ccy - baseH / 2 - band, w, h };
}

/** Android 悬浮窗拖动/旋转结束后的贴边终点计算。 */
export function computeAndroidSnapTarget(opts: {
  tx: number;
  ty: number;
  bounds: StaticBounds | null;
  contentScaleCss: number;
  screenW: number;
  screenH: number;
  snapZonePx: number;
  forceNearestEdge: boolean;
}): { tx: number; ty: number } {
  let { tx, ty } = opts;
  const { bounds: b, contentScaleCss: s, screenW, screenH } = opts;
  if (!b || !(screenW > 0)) return { tx, ty };
  const zone = opts.forceNearestEdge ? 0 : opts.snapZonePx;
  const charL = tx + b.minX * s;
  const charR = tx + b.maxX * s;
  const charT = ty - b.maxY * s;
  const charB = ty - b.minY * s;
  // 旋转前已贴边：不受感应带限制，按新尺寸选择最近屏边；越界的另一轴仍归位。
  const gaps = [charL, screenW - charR, charT, screenH - charB].map(Math.abs);
  const nearest = opts.forceNearestEdge ? gaps.indexOf(Math.min(...gaps)) : -1;
  if (charL <= zone || nearest === 0) tx -= charL;
  else if (charR >= screenW - zone || nearest === 1) tx += screenW - charR;
  if (charT <= zone || nearest === 2) ty -= charT;
  else if (charB >= screenH - zone || nearest === 3) ty += screenH - charB;
  return { tx, ty };
}

export interface WorkAreaRect {
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor?: number;
}

/**
 * 校验启动恢复的桌面舞台位置（物理 px）是否落在任一当前显示器工作区内；
 * 若已完全出屏（或仅剩透明渲染余量擦边，例如拔掉副屏或改了分辨率），
 * 则钳制回兜底显示器（优先主屏）的工作区内，避免启动后窗口落在屏幕外。
 */
export function clampRestoredStagePosition(opts: {
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  renderMarginRatio?: number;
  workAreas: readonly WorkAreaRect[];
  fallback: WorkAreaRect | null;
}): { x: number; y: number; clamped: boolean } {
  const { x, y, width, height, scaleFactor, workAreas, fallback } = opts;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    workAreas.length === 0
  ) {
    return { x, y, clamped: false };
  }
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const defaultSf = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  // 扣除舞台四周透明渲染余量后校验实体重叠，避免大缩放下仅透明留白擦边被误判为可见。
  const marginRatio = Number.isFinite(opts.renderMarginRatio) && opts.renderMarginRatio! > 1
    ? opts.renderMarginRatio!
    : 1;
  const padW = marginRatio > 1 ? (w * (1 - 1 / marginRatio)) / 2 : 0;
  const padH = marginRatio > 1 ? (h * (1 - 1 / marginRatio)) / 2 : 0;
  const cx = x + padW;
  const cy = y + padH;
  const cw = Math.max(1, w - 2 * padW);
  const ch = Math.max(1, h - 2 * padH);
  for (const wa of workAreas) {
    if (!(wa.width > 0) || !(wa.height > 0)) continue;
    const waSf = Number.isFinite(wa.scaleFactor) && wa.scaleFactor! > 0 ? wa.scaleFactor! : defaultSf;
    const minVisW = Math.min(cw * 0.25, 64 * waSf);
    const minVisH = Math.min(ch * 0.25, 64 * waSf);
    const overlapW = Math.min(cx + cw, wa.x + wa.width) - Math.max(cx, wa.x);
    const overlapH = Math.min(cy + ch, wa.y + wa.height) - Math.max(cy, wa.y);
    if (overlapW >= minVisW && overlapH >= minVisH) {
      return { x, y, clamped: false };
    }
  }
  const target = fallback ?? workAreas.find(wa => wa.width > 0 && wa.height > 0);
  if (!target) return { x, y, clamped: false };
  const maxX = Math.max(target.x, target.x + target.width - w);
  const maxY = Math.max(target.y, target.y + target.height - h);
  return {
    x: Math.round(Math.min(Math.max(x, target.x), maxX)),
    y: Math.round(Math.min(Math.max(y, target.y), maxY)),
    clamped: true,
  };
}

/** 计算上报给 Rust `sync_chat_anchor` 的归一化角色可见矩形。 */
export function computeChatAnchorNorm(opts: {
  rect: BoxRect;
  viewportW: number;
  viewportH: number;
  bounds: StaticBounds | null;
  boundsH: number;
  renderMarginRatio: number;
}): { x: number; y: number; w: number; h: number } {
  const left = opts.rect.left;
  let top = opts.rect.top;
  const w = opts.rect.width || opts.viewportW;
  let h = opts.rect.height || opts.viewportH;
  if (opts.bounds && w > 0 && h > 0) {
    const s = h / opts.renderMarginRatio / (opts.boundsH || 1);
    top += h / 2 - opts.bounds.maxY * s;
    h = (opts.bounds.maxY - opts.bounds.minY) * s;
  }
  return {
    x: left / opts.viewportW,
    y: top / opts.viewportH,
    w: w / opts.viewportW,
    h: h / opts.viewportH,
  };
}
