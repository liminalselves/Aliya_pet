/** 壳层桥接：聊天初始化、Tauri/Web 设置同步、透明/穿透策略同步、壳动作路由与 Android 原生拖动回调。 */

import type { AndroidShell, PlatformKind } from '../platform';
import type { PetSettings } from '../settings';
import type { ChatController, ChatStorage } from '../chat/controller';
import type { ChatView } from '../chat/view';
import type { ChatPerformance } from '../chat/performance';
import type { PerformanceCue } from '../chat/types';
import type { PetAI } from '../pet-ai';
import type { InteractionService } from '../interaction/interaction';
import type { BehaviorService } from '../behavior';
import type { LiftPose } from '../lift-pose';
import type { DialogueBubble } from '../dialogue/bubble';

export type ShellActionPayload = { action: string; value?: boolean; name?: string; duration?: number };

export interface RemoteChatState {
  open: boolean;
  busy: boolean;
  typing: boolean;
  replying: boolean;
}

export interface ShellBridgeHost {
  readonly platform: PlatformKind;
  readonly isEmbed: boolean;
  readonly wrapWindow: boolean;
  readonly canvas: HTMLCanvasElement | null;
  readonly settings: PetSettings;
  readonly paused: boolean;
  readonly dragging: boolean;
  readonly leftDown: boolean;
  readonly modelReady: boolean;
  readonly modelMotionNames: string[];
  readonly ai: PetAI | null;
  readonly interaction: InteractionService | null;
  readonly behavior: BehaviorService | null;
  readonly lift: LiftPose | undefined;
  readonly bubble: DialogueBubble | null;

  remoteChat: RemoteChatState;
  chatLauncher: HTMLElement | null;
  chat: ChatController | null;
  chatView: ChatView | null;
  chatPerformance: ChatPerformance | null;
  hitMaskLastMs: number;
  settingsSyncTask: Promise<void> | null;
  settingsSyncListeners: Set<string>;
  globalMouse: { x: number; y: number } | null;
  fullClickThrough: boolean;
  displayStateKey: string;
  displaySync: Promise<unknown>;
  shellActionsReady: boolean;
  readonly pendingShellActions: ShellActionPayload[];

  nativeDragging: boolean;
  nativeDragVelX: number;
  nativeDragVelY: number;
  nativeDragMoveMs: number;
  liftPivot: { x: number; y: number } | null;
  pinballCaughtPointerId: number | null;
  dragCandidate: boolean;
  originCssX: number;
  originCssY: number;
  appliedRectX: number;
  appliedRectY: number;
  leftDownMut: boolean;
  draggingMut: boolean;

  getAndroidShell(): AndroidShell | null;
  loadTauriCore(): Promise<typeof import('@tauri-apps/api/core')>;
  loadTauriEvent(): Promise<typeof import('@tauri-apps/api/event')>;
  loadSettings(): PetSettings;
  clampPetOpacity(v: number): number;
  createChatDeps(storage: ChatStorage | undefined): {
    chat: ChatController;
    createPerformance: (opts: ConstructorParameters<typeof ChatPerformance>[0]) => ChatPerformance;
    createView: (onToggle: (open: boolean) => void) => ChatView;
  };
  applySettings(s: PetSettings, restoreWindow?: boolean): void;
  broadcastSettings(): void;
  syncChatLauncherVisible(): void;
  onShellAction(p: ShellActionPayload): void;
  cycleSize(): Promise<void>;
  resetPosition(): void;
  setPinballMode(enabled: boolean): void;
  playRandom(source: 'ambient' | 'manual'): void;
  cancelPinball(): void;
  hidePinballCatchHud(immediate?: boolean): void;
  capturePinballCatch(): unknown;
  cancelSnapAnimation(): void;
  cancelInteraction(): void;
  resetDragState(): void;
  publishHitMask(): void;
  activity(): void;
  modelPointAt(clientX: number, clientY: number): { x: number; y: number } | null;
  wrapToRefNorm(xCss: number, yCss: number): { nx: number; ny: number };
  sampleReleaseVelocity(vx: number, vy: number, lastMoveMs: number): { vx: number; vy: number; speed: number };
  computeReleaseInertia(vx: number, vy: number, lastMoveMs: number): { dxCss: number; dyCss: number; durMs: number };
  willLaunchPinball(vx: number, vy: number): boolean;
  onDragFinished(
    allowInertia?: boolean,
    presetInertia?: { dxCss: number; dyCss: number; durMs: number },
    presetVel?: { vx: number; vy: number }
  ): void;
}

/** 初始化聊天系统：Windows 独立窗入口 + 跨窗事件，Android/Web 内嵌 ChatView。 */
export function initializeChat(host: ShellBridgeHost): void {
  // 嵌入网页只展示本地互动；聊天需要登录，留在应用里。
  if (host.wrapWindow || host.isEmbed) return;
  let storage: ChatStorage | undefined;
  try {
    storage = window.localStorage;
  } catch {
    /* 存储被禁用时使用内存。 */
  }
  const deps = host.createChatDeps(storage);
  host.chat = deps.chat;
  host.chatPerformance = deps.createPerformance({
    expressions: () => host.ai?.expressions() ?? [],
    // 聊天只认 Live2D 动作（与上报清单一致），程序微动只给互动用。
    actions: () => host.modelMotionNames,
    expression: () => host.ai?.state().expression ?? null,
    express: name => { host.ai?.express(name); },
    clearExpression: () => host.ai?.clearExpression(),
    play: name => { host.ai?.play(name); },
    busy: () => host.paused || host.dragging || host.leftDown || (host.interaction?.isBusy ?? false),
  });
  if (host.platform === 'tauri') {
    const launcher = document.createElement('button');
    launcher.className = 'chat-launcher';
    launcher.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M4 3h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9.4L4 21.6V18H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg><span>聊天</span>';
    launcher.setAttribute('aria-label', '和 Aliya 聊天');
    launcher.setAttribute('aria-pressed', 'false');
    document.body.append(launcher);
    host.chatLauncher = launcher;
    host.syncChatLauncherVisible();
    launcher.onclick = () => {
      // 开关式：再点一次收起输入框
      host.loadTauriCore()
        .then(m => m.invoke(host.remoteChat.open ? 'hide_chat' : 'show_chat'))
        .catch(() => {
          const label = launcher.querySelector('span');
          if (!label) return;
          label.textContent = '打开失败';
          setTimeout(() => { label.textContent = '聊天'; }, 1500);
        });
    };
    void host.loadTauriEvent().then(async events => {
      await events.listen<RemoteChatState>('chat-state', e => {
        host.remoteChat = e.payload;
        if (e.payload.open) host.bubble?.cancel();
        // 聊天窗口关闭即结束本轮表演，表情回状态默认（持久表情不跨会话保留）
        if (!e.payload.open) host.chatPerformance?.cancel();
        if (host.chatLauncher) {
          host.chatLauncher.classList.toggle('open', e.payload.open);
          host.chatLauncher.setAttribute('aria-pressed', String(e.payload.open));
          // chat 已打开时从模型脚下移除入口，避免窗口与按钮隔出一层「外挂」感。
          host.syncChatLauncherVisible();
        }
        // 记忆开关状态（chat-state 由壳按窗口可见性广播），下次启动据此恢复。
        try {
          storage?.setItem('aliya_chat_open', e.payload.open ? '1' : '0');
        } catch {
          /* 存储不可用则跳过 */
        }
      });
      await events.listen<PerformanceCue>('chat-cue', e => {
        if (!host.paused) host.chatPerformance?.cue(e.payload);
      });
      await events.listen('chat-cancel', () => host.chatPerformance?.cancel());
      await events.listen<{ enabled?: boolean }>('game-mode-changed', e => {
        if (e.payload?.enabled) {
          host.cancelInteraction();
          host.resetDragState();
        }
      });
    });
    // 上次退出时聊天窗开着则直接恢复；定位在 pet Moved 事件中自校正。
    try {
      if (storage?.getItem('aliya_chat_open') === '1') {
        void host.loadTauriCore().then(m => m.invoke('show_chat')).catch(() => {});
      }
    } catch {
      /* 存储不可用则每次手动打开 */
    }
    return;
  }
  host.chatView = deps.createView(open => {
    host.bubble?.cancel();
    host.cancelInteraction();
    host.resetDragState();
    host.hitMaskLastMs = -Infinity;
    if (!open) host.chatPerformance?.cancel();
  });
  host.chat.onCue = cue => {
    if (host.chatView?.isOpen && !host.paused) host.chatPerformance?.cue(cue);
  };
  host.chat.onCancelPerformance = () => host.chatPerformance?.cancel();
  const mobile = host.platform === 'android' || (host.platform === 'web' && matchMedia('(max-width: 560px)').matches);
  document.body.classList.toggle('chat-mobile', mobile);
  host.chatView.setLauncherEnabled(host.settings.showChatButton);
  if (host.platform === 'android') host.chatView.setOpen(true);
}

/** 设置窗口/托盘事件接线；模型重载时复用注册任务，避免重复监听。 */
export function wireSettingsSync(host: ShellBridgeHost): Promise<void> {
  if (host.platform === 'web' && !host.isEmbed && typeof window !== 'undefined' && !host.settingsSyncTask) {
    window.addEventListener?.('storage', (e) => {
      if (e.key === 'aliya_pet_settings_v1') host.applySettings(host.loadSettings(), false);
    });
    return (host.settingsSyncTask = Promise.resolve());
  }
  if (host.platform !== 'tauri') return Promise.resolve();
  return (host.settingsSyncTask ??= host.loadTauriEvent().then(async (ev) => {
    const installed = host.settingsSyncListeners;
    const listen = async <T>(name: string, handler: import('@tauri-apps/api/event').EventCallback<T>) => {
      if (installed.has(name)) return;
      try {
        await ev.listen<T>(name, handler);
        installed.add(name);
      } catch (error) {
        throw new Error(`${name}: ${String(error)}`);
      }
    };
    // 等待全部结果，保留已成功的监听；重试只补装失败项。
    const results = await Promise.allSettled([
      listen<PetSettings>('settings-changed', (e) => {
        if (!e.payload || typeof e.payload !== 'object') return;
        host.applySettings(e.payload, false);
      }),
      listen<ShellActionPayload>('tray-action', (e) => {
        const p = e.payload;
        if (!p || typeof p.action !== 'string') return;
        host.onShellAction(p);
      }),
      // Rust 全局光标广播（物理 px）：光标不在窗口上时视线也要跟随
      listen<{ x: number; y: number }>('global-mouse', (e) => {
        if (!host.behavior || host.wrapWindow) return;
        if (Number.isFinite(e.payload.x) && Number.isFinite(e.payload.y)) {
          host.globalMouse = e.payload;
        }
      }),
    ]);
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }).catch(error => {
    host.settingsSyncTask = null;
    throw error;
  }));
}

/** 合成层透明度不改变 WebGL 原始 alpha，命中采样及阈值保持原样。 */
export function applyPetDisplay(host: ShellBridgeHost, s: PetSettings): void {
  const opacity = host.clampPetOpacity(s.petOpacity);
  // Android 主界面不受透明度影响；Android 悬浮窗由原生 WindowManager.LayoutParams.alpha
  // 直接承担透明度（避免与 CSS opacity 叠加二次变暗，同时不改变 WebGL 原始 alpha 掩码）。
  if (host.canvas) host.canvas.style.opacity = host.platform === 'android' ? '' : String(opacity / 100);
  // Android 主界面包含聊天：绝不对 Activity 整窗禁用触摸。
  const full = (host.platform !== 'android' || host.wrapWindow) &&
    (s.fullClickThrough === true || opacity === 0);
  if (full && !host.fullClickThrough) {
    host.fullClickThrough = true;
    host.cancelPinball();
    host.hidePinballCatchHud(true);
    host.cancelInteraction();
    host.resetDragState();
    if (host.platform === 'android') host.getAndroidShell()?.setInteracting(false);
  }
  const restoring = host.fullClickThrough && !full;
  host.fullClickThrough = full;
  // 即使暂停渲染，也立即重报保留的原始剪影；不发送全零或全一替代掩码。
  if (restoring) host.publishHitMask();
  const key = `${host.platform === 'android' ? opacity : full}:${s.fullClickThrough === true}`;
  if (host.displayStateKey === key) return;
  host.displayStateKey = key;
  if (host.platform === 'android') {
    host.getAndroidShell()?.setPetDisplay?.(opacity, s.fullClickThrough === true);
  } else if (host.platform === 'tauri') {
    // 串行 IPC：快速开关不能让旧响应覆盖新状态；不修改或清空已有 Alpha 掩码。
    host.displaySync = (host.displaySync ?? Promise.resolve()).then(async () => {
      const { invoke } = await host.loadTauriCore();
      await invoke('set_pet_click_through', { enabled: full });
      await invoke('sync_click_through_menu', { checked: s.fullClickThrough === true });
    }).catch(error => {
      host.displayStateKey = '';
      console.error('Failed to synchronize pet display state', error);
    });
  }
}

/** 壳动作分发路由（Windows 托盘/设置窗口、Android 设置页统一入口）。 */
export function dispatchShellAction(host: ShellBridgeHost, p: ShellActionPayload): void {
  if (!host.shellActionsReady && [
    'open-chat', 'play-action', 'random-speech', 'express', 'clear-expression', 'set-state',
  ].includes(p.action)) {
    // 启动阶段连续点随机台词只补发一次，不积压一串气泡。
    if (p.action !== 'random-speech' || !host.pendingShellActions.some(a => a.action === p.action)) {
      host.pendingShellActions.push({ ...p });
    }
    return;
  }
  switch (p.action) {
    case 'open-chat':
      if (host.chatView && !host.chatView.isOpen) host.chatView.setOpen(true);
      break;
    case 'cycle-size':
      void host.cycleSize();
      break;
    case 'always-on-top':
      // Rust 已应用到窗口，这里只同步存储与其他开关
      host.applySettings({ ...host.settings, alwaysOnTop: p.value ?? true }, false);
      host.broadcastSettings();
      break;
    case 'reset-position':
      host.resetPosition();
      break;
    case 'full-click-through':
      host.applySettings(
        { ...host.settings, fullClickThrough: p.value ?? !host.settings.fullClickThrough },
        false
      );
      host.broadcastSettings();
      break;
    case 'reset-opacity':
      host.applySettings({ ...host.settings, petOpacity: 100 }, false);
      host.broadcastSettings();
      break;
    case 'pinball-mode':
      host.setPinballMode(p.value ?? !host.settings.pinballMode);
      break;
    case 'toggle-pinball-mode':
      host.setPinballMode(!host.settings.pinballMode);
      break;
    case 'play-action':
      if (p.name) host.ai?.play(p.name);
      break;
    case 'random-speech':
      host.playRandom('manual');
      break;
    // 表情/状态（设置窗口「表情与状态」面板）
    case 'express':
      if (p.name) host.ai?.express(p.name, p.duration);
      break;
    case 'clear-expression':
      host.ai?.clearExpression();
      break;
    case 'set-state':
      // name 缺省 = 回到自动
      host.ai?.setState(p.name || null);
      break;
  }
}

/** 悬浮窗原生拖动开始（Android OnTouchListener 接管窗口搬运）。 */
export function handleNativeDragStart(host: ShellBridgeHost, downCssX?: number, downCssY?: number): void {
  host.nativeDragging = true;
  host.nativeDragVelX = 0;
  host.nativeDragVelY = 0;
  host.nativeDragMoveMs = 0;
  const rect = host.canvas?.getBoundingClientRect?.();
  host.liftPivot = rect && Number.isFinite(downCssX) && Number.isFinite(downCssY)
    ? host.modelPointAt(rect.left + downCssX!, rect.top + downCssY!)
    : null;
  host.capturePinballCatch();
  host.cancelSnapAnimation();
  host.pinballCaughtPointerId = null;
  host.leftDownMut = false;
  host.dragCandidate = false;
  if (host.draggingMut && host.canvas) host.canvas.style.cursor = '';
  host.draggingMut = false;
  // 壳在 MOVE 超阈值时抢走手势，DOWN 已透传给 WebView——
  // 兜底再清一次，避免抚摸按下态或 jsInteracting 残留。
  host.cancelInteraction();
  host.getAndroidShell()?.setInteracting(false);
  host.interaction?.dragReaction.beginDrag();
  host.interaction?.beginHold();
  if (host.behavior) host.behavior.isDragging = true;
}

/** 悬浮窗原生拖动期间的节流速度同步（CSS px/s）：驱动 LiftPose 钟摆与晃头。 */
export function handleNativeDragMove(host: ShellBridgeHost, vxCss: number, vyCss: number, dtSec = 0.033): void {
  if (!host.nativeDragging || !Number.isFinite(vxCss)) return;
  host.activity();
  const vy = Number.isFinite(vyCss) ? vyCss : 0;
  host.nativeDragVelX = vxCss;
  host.nativeDragVelY = vy;
  host.nativeDragMoveMs = performance.now();
  if (host.settings?.pinballMode) {
    host.interaction?.dragReaction.onDragMove?.(Math.hypot(vxCss, vy));
  } else {
    const shake = host.interaction?.dragReaction.onDragMotion?.(vxCss, vy, dtSec);
    if (shake?.shakeTriggered) host.interaction?.onDragShake?.();
  }
  host.interaction?.updateHoldVelocity(vxCss, vy);
  host.lift?.setVelocity(vxCss, vy);
}

/** 悬浮窗原生拖动结束：同步位移、触发反应链、启动惯性或弹球。 */
export function handleNativeDragEnd(
  host: ShellBridgeHost,
  dxCss: number,
  dyCss: number,
  maxSpeedPxPerSec: number,
  cancelled: boolean,
  upCssX?: number,
  upCssY?: number,
  releaseVxCss?: number,
  releaseVyCss?: number
): void {
  host.activity();
  host.nativeDragging = false;
  host.cancelSnapAnimation();
  host.originCssX += dxCss;
  host.originCssY += dyCss;
  host.appliedRectX += dxCss;
  host.appliedRectY += dyCss;
  if (host.behavior) host.behavior.isDragging = false;
  let inertia: { dxCss: number; dyCss: number; durMs: number } | undefined;
  let releaseVel: { vx: number; vy: number } | undefined;
  if (cancelled) {
    host.interaction?.dragReaction.cancel();
    host.interaction?.procedural.cancelAll();
  } else {
    const hasReleaseVel = Number.isFinite(releaseVxCss) && Number.isFinite(releaseVyCss);
    const vx = hasReleaseVel ? releaseVxCss! : host.nativeDragVelX;
    const vy = hasReleaseVel ? releaseVyCss! : host.nativeDragVelY;
    const lastMoveMs = hasReleaseVel ? 0 : host.nativeDragMoveMs;
    const sampled = host.sampleReleaseVelocity(vx, vy, lastMoveMs);
    releaseVel = { vx: sampled.vx, vy: sampled.vy };
    const wantsPinball = host.willLaunchPinball(sampled.vx, sampled.vy);
    if (!wantsPinball) {
      inertia = host.computeReleaseInertia(vx, vy, lastMoveMs);
    }
    const hasUp = Number.isFinite(upCssX) && Number.isFinite(upCssY) && host.modelReady;
    const norm = hasUp ? host.wrapToRefNorm(upCssX!, upCssY!) : { nx: 0.5, ny: 0.5 };
    host.interaction?.dragReaction.onDragMove(maxSpeedPxPerSec);
    host.interaction?.onClick(
      {
        normX: norm.nx,
        normY: norm.ny,
        pxX: upCssX ?? 0,
        pxY: upCssY ?? 0,
        dtSeconds: 0.016,
        leftPressed: false,
        isSecondary: false,
        pointerType: 'touch',
      },
      true,
      wantsPinball ? { pinballLaunch: true } : undefined
    );
  }
  host.nativeDragVelX = 0;
  host.nativeDragVelY = 0;
  host.nativeDragMoveMs = 0;
  host.onDragFinished(!cancelled, inertia, releaseVel);
}
