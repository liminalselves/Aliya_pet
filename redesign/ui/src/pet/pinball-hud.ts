/** 弹球模式「接住得分」HUD 浮层与跨端派发控制器。 */

import type { PinballCatchScore } from '../pinball';
import type { BoxRect } from './hit-mask';
import type { StaticBounds } from './geometry';

export interface PinballHudHost {
  isAndroidWrap(): boolean;
  sendNativeHud(json: string): boolean;
  playBubbleFallback(text: string): boolean;
  getCanvasRect(): BoxRect | null;
  getFallbackRectSize(): { w: number; h: number };
  getDynamicBounds(): StaticBounds | null;
  getStaticBounds(): StaticBounds | null;
  getViewportTransform(): { originX: number; originY: number; scale: number };
  getDpr(): number;
}

export class PinballCatchHud {
  private _el: HTMLElement | null = null;
  private _hideTimer: ReturnType<typeof setTimeout> | null = null;
  private _closeTimer: ReturnType<typeof setTimeout> | null = null;

  public hide(host: PinballHudHost, immediate = false): void {
    if (this._hideTimer) {
      clearTimeout(this._hideTimer);
      this._hideTimer = null;
    }
    if (this._closeTimer) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
    if (immediate && host.isAndroidWrap()) host.sendNativeHud('');
    const el = this._el;
    if (!el) return;
    if (immediate) {
      el.hidden = true;
      el.classList?.remove?.('show', 'closing');
      return;
    }
    el.classList?.remove?.('show');
    el.classList?.add?.('closing');
    this._closeTimer = setTimeout(() => {
      this._closeTimer = null;
      if (this._el) {
        this._el.hidden = true;
        this._el.classList?.remove?.('closing');
      }
    }, 220);
  }

  public show(host: PinballHudHost, result: PinballCatchScore): void {
    if (host.isAndroidWrap()) {
      const rect = host.getCanvasRect();
      const b = host.getDynamicBounds();
      const fallback = host.getFallbackRectSize();
      let centerX = (rect?.width ?? fallback.w) / 2;
      let headY = (rect?.height ?? fallback.h) * 0.18;
      if (rect && b) {
        const t = host.getViewportTransform();
        const dpr = host.getDpr() || 1;
        centerX = (t.originX + ((b.minX + b.maxX) / 2) * t.scale) / dpr;
        headY = (t.originY - b.maxY * t.scale) / dpr;
      }
      const sent = host.sendNativeHud(
        JSON.stringify({
          score: result.score,
          speedPxPerSec: result.speedPxPerSec,
          sizePercent: result.sizePercent,
          centerX,
          headY,
        })
      );
      if (sent) return;
    }

    const fallbackText = `抓到啦 +${result.score} 分\n速度 ${result.speedPxPerSec} px/s · 大小 ${result.sizePercent}%`;
    if (host.playBubbleFallback(fallbackText)) return;

    if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') {
      return;
    }
    if (this._hideTimer) {
      clearTimeout(this._hideTimer);
      this._hideTimer = null;
    }
    if (this._closeTimer) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }

    let el = this._el;
    if (!el) {
      el = document.createElement('div');
      el.id = 'pinball-catch-hud';
      el.className = 'pinball-catch-hud';
      el.setAttribute?.('role', 'status');
      el.setAttribute?.('aria-live', 'polite');
      const scoreEl = document.createElement('div');
      scoreEl.className = 'pinball-catch-score';
      const metaEl = document.createElement('div');
      metaEl.className = 'pinball-catch-meta';
      el.appendChild(scoreEl);
      el.appendChild(metaEl);
      document.body.appendChild(el);
      this._el = el;
    }
    const scoreEl = el.children[0] as HTMLElement | undefined;
    const metaEl = el.children[1] as HTMLElement | undefined;
    if (scoreEl) scoreEl.textContent = `抓到啦 +${result.score} 分`;
    if (metaEl) metaEl.textContent = `速度 ${result.speedPxPerSec} px/s · 大小 ${result.sizePercent}%`;

    const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 400;
    const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 400;
    let anchorX = vw / 2;
    let anchorY = Math.round(vh * 0.22);
    const rect = host.getCanvasRect();
    const b = host.getStaticBounds();
    if (rect && b) {
      const t = host.getViewportTransform();
      const dpr = host.getDpr() || 1;
      anchorX = rect.left + (t.originX + ((b.minX + b.maxX) / 2) * t.scale) / dpr;
      anchorY = rect.top + (t.originY - b.maxY * t.scale) / dpr;
    } else if (rect && rect.width > 0) {
      anchorX = rect.left + rect.width / 2;
      anchorY = rect.top + rect.height * 0.18;
    }
    el.style.visibility = 'hidden';
    el.hidden = false;
    el.classList?.remove?.('show', 'closing');
    const w = el.offsetWidth || 180;
    const h = el.offsetHeight || 44;
    const left = Math.min(Math.max(8, Math.round(anchorX - w / 2)), Math.max(8, vw - w - 8));
    const top = Math.min(Math.max(8, Math.round(anchorY - h - 10)), Math.max(8, vh - h - 8));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.visibility = '';
    void el.offsetWidth;
    el.classList?.add?.('show');

    if (typeof setTimeout === 'function') {
      this._hideTimer = setTimeout(() => {
        this._hideTimer = null;
        this.hide(host, false);
      }, 2200);
    }
  }
}
