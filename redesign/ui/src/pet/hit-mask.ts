/** 像素穿透命中掩码：位打包 Base64、区域裁剪、双缓冲 Alpha 采样与 WebGL 圆形探针。 */

export interface BoxRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

let _packedScratch: Uint8Array | null = null;

/** 将 0/1 字节网格按 LSB-first 位打包为标准 Base64（与 Rust `decode_base64` 协议对齐）。
 *  不依赖全局 `btoa`，确保纯 Node/VM 单测与 WebView 行为一致。 */
export function packHitMaskBitsBase64(data: Uint8Array): string {
  const byteLen = (data.length + 7) >> 3;
  let packed = _packedScratch;
  if (!packed || packed.length !== byteLen) {
    packed = new Uint8Array(byteLen);
    _packedScratch = packed;
  } else {
    packed.fill(0);
  }
  for (let i = 0; i < data.length; i++) {
    if (data[i] !== 0) packed[i >> 3] |= 1 << (i & 7);
  }
  let out = '';
  for (let i = 0; i < byteLen; i += 3) {
    const a = packed[i];
    const hasB = i + 1 < byteLen;
    const hasC = i + 2 < byteLen;
    const b = hasB ? packed[i + 1] : 0;
    const c = hasC ? packed[i + 2] : 0;
    out += BASE64_ALPHABET[a >> 2];
    out += BASE64_ALPHABET[((a & 3) << 4) | (b >> 4)];
    out += hasB ? BASE64_ALPHABET[((b & 15) << 2) | (c >> 6)] : '=';
    out += hasC ? BASE64_ALPHABET[c & 63] : '=';
  }
  return out;
}

export function unionRect(rects: BoxRect[]): BoxRect {
  let l = Infinity;
  let t = Infinity;
  let r = -Infinity;
  let b = -Infinity;
  for (const x of rects) {
    if (!(x.width > 0 && x.height > 0)) continue;
    l = Math.min(l, x.left);
    t = Math.min(t, x.top);
    r = Math.max(r, x.left + x.width);
    b = Math.max(b, x.top + x.height);
  }
  return l < r && t < b
    ? { left: l, top: t, width: r - l, height: b - t }
    : { left: 0, top: 0, width: 0, height: 0 };
}

export function clipRect(x: BoxRect, w: number, h: number): BoxRect {
  const l = Math.max(0, x.left);
  const t = Math.max(0, x.top);
  const r = Math.min(w, x.left + x.width);
  const b = Math.min(h, x.top + x.height);
  // 区域退化（尚未布局）时退回整窗，保持旧行为。
  return r - l >= 1 && b - t >= 1
    ? { left: l, top: t, width: r - l, height: b - t }
    : { left: 0, top: 0, width: w, height: h };
}

/** 双缓冲采样 RGBA 字节流为 0/1 占用网格并判断是否与上一帧相同。 */
export function sampleAlphaMask(
  rgba: Uint8ClampedArray,
  total: number,
  alphaThreshold: number,
  prevData: Uint8Array,
  prevRows: number,
  rows: number,
  scratchIn: Uint8Array | null
): { scratch: Uint8Array; samePixels: boolean; opaqueCount: number } {
  const scratch = scratchIn && scratchIn.length === total ? scratchIn : new Uint8Array(total);
  let opaqueCount = 0;
  for (let i = 0; i < total; i++) {
    const opaque = rgba[i * 4 + 3] > alphaThreshold ? 1 : 0;
    scratch[i] = opaque;
    opaqueCount += opaque;
  }
  let samePixels = rows === prevRows && prevData.length === total;
  if (samePixels) {
    for (let i = 0; i < total; i++) {
      if (scratch[i] !== prevData[i]) {
        samePixels = false;
        break;
      }
    }
  }
  return { scratch, samePixels, opaqueCount };
}

/** 回退掩码命中查询：画布不可读时按缓存网格判定点位是否不透明。 */
export function isMaskOpaqueAtPoint(
  clientX: number,
  clientY: number,
  maskData: Uint8Array | null | undefined,
  cols: number,
  rows: number,
  region: BoxRect
): boolean {
  if (!maskData?.length || !rows) return true;
  const gx = Math.min(cols - 1, Math.max(0, Math.floor(((clientX - region.left) / Math.max(1, region.width)) * cols)));
  const gy = Math.min(rows - 1, Math.max(0, Math.floor(((clientY - region.top) / Math.max(1, region.height)) * rows)));
  return maskData[gy * cols + gx] !== 0;
}

/** 在 WebGL 渲染缓冲中沿触点圆形半径探查是否存在不透明角色像素。 */
export function probeGlCharacterAlpha(opts: {
  gl: WebGLRenderingContext;
  frameBuffer: WebGLFramebuffer | null;
  canvasWidth: number;
  canvasHeight: number;
  rect: BoxRect;
  clientX: number;
  clientY: number;
  pointerType: string;
  mirror: boolean;
  alphaThreshold: number;
  beforeRead?: () => void;
}): boolean {
  const { gl, rect, canvasWidth, canvasHeight } = opts;
  if (rect.width <= 0 || rect.height <= 0) return true;
  const sx = canvasWidth / rect.width;
  const sy = canvasHeight / rect.height;
  // 镜像是画布 CSS 翻转：屏幕左右与缓冲左右相反。
  const lx = (opts.clientX - rect.left) * sx;
  const bx = opts.mirror ? canvasWidth - lx : lx;
  const by = canvasHeight - (opts.clientY - rect.top) * sy; // GL 原点在左下
  const radius = Math.max(2, Math.round((opts.pointerType === 'mouse' ? 6 : 10) * sx));
  const x0 = Math.max(0, Math.floor(bx - radius));
  const y0 = Math.max(0, Math.floor(by - radius));
  const x1 = Math.min(canvasWidth, Math.ceil(bx + radius));
  const y1 = Math.min(canvasHeight, Math.ceil(by + radius));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w <= 0 || h <= 0) return false;
  opts.beforeRead?.();
  const px = new Uint8Array(w * h * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, opts.frameBuffer);
  gl.readPixels(x0, y0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  const r2 = radius * radius;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x0 + x + 0.5 - bx;
      const dy = y0 + y + 0.5 - by;
      if (dx * dx + dy * dy <= r2 && px[(y * w + x) * 4 + 3] > opts.alphaThreshold) return true;
    }
  }
  return false;
}
