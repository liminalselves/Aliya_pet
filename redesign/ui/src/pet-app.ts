import { ChatController, type ChatStorage } from './chat/controller';
import { MskAuth } from './chat/msk/auth';
import { ChatBackgroundLayer } from './chat-background';
import { ChatView } from './chat/view';
import { ChatPerformance } from './chat/performance';
import { CubismFramework } from '@framework/live2dcubismframework';
import { CubismMatrix44 } from '@framework/math/cubismmatrix44';
import { PetModel } from './pet-model';
import { LiftPose, liftMatrix } from './lift-pose';
import {
  PinballPhysics,
  computePinballCatchScore,
  type PinballBounds,
  type PinballCatchScore,
} from './pinball';
import { InteractionCoordinator, type SpeechSource } from './interaction/coordination';
import { timeScene, type ResolvedDialogue } from './dialogue/dialogue';
import { ReactionLibrary } from './interaction/reactions';
import { DialogueBubble } from './dialogue/bubble';
import { bubbleFontFor, fitBubble } from './dialogue/bubble-fit';
import { AndroidDialogueBubble } from './dialogue/android-bubble';
import { HitAreas } from './interaction/hit-areas';
import { showStartupNotice } from './startup-notice';
import { InteractionService, type PetInteractionEvent } from './interaction/interaction';
import { PointerContext } from './interaction/petting-recognizer';
import { BehaviorService } from './behavior';
import { StateEngine, loadDailyInteractionStats, saveDailyInteractionStats } from './state';
import { PetAI } from './pet-ai';
import { ACTIONS, isMotion } from './catalog';
import { isProceduralReactionType, proceduralReaction } from './interaction/procedural';
import {
  PetSettings,
  DEFAULT_SCALE_PERCENT,
  DEFAULT_SETTINGS,
  clampPetOpacity,
  clampScale,
  hasSavedSettings,
  hotkeyFromEvent,
  loadSettings,
  nextSizePreset,
  percentToScale,
  saveSettings,
  scaleRangeFor,
  scaleToPercent,
} from './settings';
import {
  platform,
  androidShell,
  isAndroidOverlay,
} from './platform';
import { assetUrl, isEmbed, postToHost } from './embed';
import {
  packHitMaskBitsBase64,
  isMaskOpaqueAtPoint,
  probeGlCharacterAlpha,
  type BoxRect,
} from './pet/hit-mask';
import {
  snapAxis,
  computeReleaseVelocity,
  computeReleaseInertia,
  computeWindowFootOffset,
  computeStageRect,
  computePhysPinballContentRect,
  computeFixedWrapWindowRect,
  computeChatAnchorNorm,
} from './pet/geometry';
import { PinballCatchHud, type PinballHudHost } from './pet/pinball-hud';
import {
  computeChatLauncherRect,
  createTauriHitMaskSender,
  maybeSendHitMask,
  publishHitMask,
  type HitMaskHost,
} from './pet/hit-mask-controller';
import {
  buildPointerContext,
  eventNorm,
  hitEventNorm,
  updatePointerLook,
  wirePointerEvents,
  wrapToRefNorm,
  type PointerHost,
} from './pet/pointer-controller';
import {
  cancelPinball,
  capturePinballCatch,
  computePinballSquashTransform,
  startPinballAndroid,
  startPinballDesktop,
  stepPinball,
  stopAndroidPinballSync,
  type PinballRuntimeHost,
} from './pet/pinball-controller';
import {
  applyDesktopGeometry,
  applyWindowSettingsAndroid,
  onDragFinished,
  onDragFinishedAndroid,
  refreshDesktopCapacity,
  resetPetPosition,
  syncWrapWindow,
  withHiddenPage,
  type WindowGeometryHost,
} from './pet/window-geometry';
import {
  computeModelViewportTransform,
  positionChatLauncher,
  positionDialogueBubble,
  stepDragPhysicsWind,
  type BubblePositionHost,
  type DragPhysicsWindOpts,
  type DragPhysicsWindState,
  type LauncherPositionHost,
  type ModelViewportTransform,
  type ModelViewportTransformOpts,
} from './pet/stage-overlay';
import {
  applyPetDisplay,
  dispatchShellAction,
  handleNativeDragEnd,
  handleNativeDragMove,
  handleNativeDragStart,
  initializeChat,
  wireSettingsSync,
  type ShellBridgeHost,
} from './pet/shell-bridge';

export { packHitMaskBitsBase64 };

/** Tauri 窗口句柄（浏览器环境为 null，拖动退化为不可用）。 */
type TauriWindow = import('@tauri-apps/api/window').Window;
type ShellAction = { action: string; value?: boolean; name?: string; duration?: number };

/**
 * 应用外壳：WebGL 画布、渲染循环（帧率上限）、模型装配与投影、
 * 指针输入接线（右键抚摸 / 左键点击 / 左键拖动窗口）、对话气泡与行为服务。
 *
 * 桌宠场景与官方 Demo 的差异：
 * - 窗口透明：clearColor(0,0,0,0)，无背景精灵。
 * - 帧率上限（?fps=N，默认 30）：空闲状态降低 CPU 占用。
 * - 窗口拖动为手动实现（setPosition 增量移动）：Tauri 原生 startDragging
 *   的模态循环会吞掉后续指针事件，快速拖动反应链需要完整事件流。
 * - 抚摸仅右键（Windows 约定），左键留给拖动/单击。
 */
export class PetApp {
  private _canvas: HTMLCanvasElement = null;
  private _gl: WebGL2RenderingContext = null;
  private _frameBuffer: WebGLFramebuffer = null;
  private _model: PetModel = null;
  private _running = false;
  private _readyReported = false;
  private _firstFrameFence: WebGLSync | null = null;
  /** 安卓主界面被辅助页整屏覆盖：渲染循环停摆（见 onShellEvent 'covered'）。 */
  private _covered = false;
  private _frameQueued = false;
  private _frameTimerId: ReturnType<typeof setTimeout> | null = null;
  private _frameRafId: number | null = null;
  private _lastFrameTime = 0;
  private _cachedCanvasRect: { left: number; top: number; width: number; height: number } | null = null;
  private _canvasRectDirty = true;
  private _canvasResizeObserver: ResizeObserver | null = null;

  // 逻辑层
  private _reactions = new ReactionLibrary();
  /** 监听先于资源加载；依赖模型/台词的操作在完整装配后按接收顺序执行。 */
  private _pendingShellActions: ShellAction[] = [];
  private _shellActionsReady = false;
  private _settingsSyncTask: Promise<void> | null = null;
  private _settingsSyncListeners = new Set<string>();
  private _shellSyncNotice: HTMLElement | null = null;
  private _hitAreas = new HitAreas();
  private _bubble: DialogueBubble = null;
  private _androidBubble: AndroidDialogueBubble | null = null;
  private _interaction: InteractionService = null;
  private _behavior: BehaviorService = null;
  private _stateEngine: StateEngine = null;
  private _stateTimer: ReturnType<typeof setInterval> | null = null;
  /** 互动临时表情到期回到状态默认表情；新的临时表情或聊天表演接管时作废。 */
  private _reactionExpressionTimer: ReturnType<typeof setTimeout> | null = null;
  private _ai: PetAI = null;
  private _remoteChat = { open: false, busy: false, typing: false, replying: false };
  private _chatLauncher: HTMLElement | null = null;
  /** 聊天入口当前 bottom 缓存（CSS px）：逐帧校正，值不变不写 style。 */
  private _launcherBottomCss = 0;
  private _launcherLeftCss = 0;
  /** 聊天入口当前缩放系数缓存（写入 --launcher-k）。 */
  private _launcherScaleK = 1;
  private _chat: ChatController | null = null;
  private _chatView: ChatView | null = null;
  private _chatPerformance: ChatPerformance | null = null;
  private _windowSettingsRevision = 0;
  /** 尺寸与位置必须成对完成；队列中尚未开始的旧请求可合并跳过。 */
  private _windowSettingsTask: Promise<void> = Promise.resolve();
  private _windowGeometryPending = 0;
  private _windowGeometryRevision = 0;
  private _windowPositionRevision = 0;
  private _windowPositionKind: 'move' | 'reset' = 'move';
  /** 原生 resize 已发生但补偿失败时保留债务；下一次用户操作先完成它，不盲目重试。 */
  private _windowResizeRecovery: ((publish?: boolean) => Promise<void>) | null = null;
  private _windowGeometryError: unknown = null;
  /** 保留原生窗口整数坐标舍去的亚像素，避免反复缩放累积漂移。 */
  private _windowResizeRemainder = { x: 0, y: 0 };
  private _coordination = new InteractionCoordinator(() => this._coordinationState());

  private _coordinationState(): { interacting: boolean; speaking: boolean; paused: boolean } {
    return {
      interacting: this._leftDown || this._dragging || this._nativeDragging || (this._interaction?.isBusy ?? false),
      // 回复展示期间也算「说话」：待机动作的表情（如生气动作的黑脸与怒气符号）会盖掉聊天表演。
      speaking: this._remoteChat.busy || this._remoteChat.typing || this._remoteChat.replying ||
        (this._bubble?.isActive ?? false) || (this._chat?.busy ?? false) ||
        (this._chatView?.typing ?? false) || (this._chatView?.replying ?? false),
      paused: this._paused || !this._running,
    };
  }

  // Tauri 窗口拖动
  private _tauriWindow: TauriWindow | null = null;
  private _winPhysX = 0;
  private _winPhysY = 0;
  private _scaleFactor = 1;
  private _metricsSynced = false;
  private _chatAnchorRevision = 0;
  private _windowMoveTask: Promise<void> | null = null;

  /** 悬浮窗内容贴合模式：固定尺寸窗口 + 像素掩码穿透（透明区域不挡下层触摸）。 */
  private _wrapWindow = false;
  /** 模型原点的屏幕位置（CSS px），贴合模式的定位锚点。 */
  private _originCssX = 0;
  private _originCssY = 0;
  /** 内容渲染比例（CSS px / 模型单位）。 */
  private _contentScaleCss = 1;
  /** 已应用到壳的窗口矩形（CSS px）。 */
  private _appliedRectX = 0;
  private _appliedRectY = 0;
  private _appliedRectW = 0;
  private _appliedRectH = 0;
  private _rectInited = false;
  /** 固定矩形需要重算下发（缩放/模型加载/吸附动画驱动）。 */
  private _rectDirty = false;
  /** 壳侧屏幕尺寸缓存（CSS px；缩放与贴边共用，避免逐帧同步桥调用）。 */
  private _screenW = 0;
  private _screenH = 0;
  /** 吸附归位动画令牌：新拖动/新吸附自增打断旧动画。 */
  private _snapAnimToken = 0;
  /**
   * 缩放补间（CSS px / 模型单位）：外窗尺寸只能单步落定，角色大小在画布内以脚底为
   * 锚平滑过渡。start=null 表示保持 from（等原生尺寸落地再开始）；settled=窗口已落定，
   * 播完即撤销，回到按窗口自然适配。
   */
  private _scaleTween: { from: number; to: number; start: number | null; settled: boolean } | null = null;
  private static readonly _scaleTweenMs = 200;
  private _snapAnimation: Animation | null = null;
  private _snapHintTimer: ReturnType<typeof setTimeout> | null = null;
  private _globalMouse: { x: number; y: number } | null = null;
  private _dpr = 1;
  /**
   * Windows 固定容量外窗：外窗按显示器允许的最大比例一次开足（启动、换显示器时才改），
   * 角色舞台（#stage）只占窗内当前比例的自然矩形，透明区域由命中掩码穿透。
   * WebView2 改窗口尺寸时旧位图按新左上角原样显示一两帧，原点移动必然错位或闪空，
   * 因此缩放全程不改原生窗口。
   */
  private _deskCapacityReady = false;
  /** 静止时舞台代表的比例（缩放补间的起点）。 */
  private _deskRestScale = 0;
  private _stageKey = '';
  /**
   * 画内缩放补间（CSS px / 模型单位）：舞台临时铺满外窗，角色以静态脚底为锚逐帧逼近 target；
   * input=最近一次设置输入时刻，静置后舞台收回目标比例的自然矩形。
   */
  private _deskScale: { shown: number; target: number; last: number; input: number } | null = null;
  /** 缩放缓动时间常数（ms）：指数逼近，连续拖动滑杆时跟手、松手后柔和落定。 */
  private static readonly _scaleEaseMs = 55;
  /** 输入静置多久后舞台收回自然矩形（ms）。 */
  private static readonly _deskScaleSettleMs = 300;
  /** 命中掩码覆盖的窗口内矩形（CSS px）。 */
  private _hitMaskRect = { left: 0, top: 0, width: 0, height: 0 };
  private _chatLayoutWidth = 0;
  /** Android 主界面聊天背景层（悬浮窗不创建）。 */
  private _chatBackground: ChatBackgroundLayer | null = null;
  private _chatBackgroundKey = '';
  /** 悬浮窗原生贴边动画进行中（原点已是终点，窗口正由壳平移）。 */
  private _nativeSnapping = false;
  /** 悬浮窗壳正在原生拖动（窗口由壳独占，暂停矩形下发）。 */
  private _nativeDragging = false;
  /** 拖动「被拎起」的整体悬挂姿态（渲染矩阵层）。 */
  private readonly _lift: LiftPose | undefined = new LiftPose();
  /** 悬挂支点（模型单位）：抓取点；原生拖动没有坐标时取上半身。 */
  private _liftPivot: { x: number; y: number } | null = null;
  private _dragWindState: DragPhysicsWindState | null = null;
  private _dragWindOpts: DragPhysicsWindOpts | null = null;
  private _viewportTransformOpts: ModelViewportTransformOpts | null = null;
  private _launcherRectDirty = true;
  private _cachedLauncherBox: BoxRect | null = null;
  private _cachedLauncherNorm: [number, number, number, number] | null = null;
  private _cachedLauncherViewW = 0;
  private _cachedLauncherViewH = 0;
  private _cachedLauncherHidden = true;
  /** 弹球模式物理（松手后保持原本大小与直立姿态，按重力抛物线弹性反弹）。 */
  private readonly _pinball: PinballPhysics | undefined = new PinballPhysics();
  private _pinballScaleFactor = 1;
  private _pinballSyncing = false;
  private _pinballNeedsSync = false;
  private _pinballSubmittedX = Number.NaN;
  private _pinballSubmittedY = Number.NaN;
  private _pinballSimMs = 0;
  private _pinballLastBounceFeedbackMs = -Infinity;
  private _androidPinballActive = false;
  private _pinballBoundsCss: PinballBounds | null = null;
  private _pinballCaughtPointerId: number | null = null;
  private _lastPinballCatch: PinballCatchScore | null = null;
  private _pinballHud: PinballCatchHud | null = null;
  private _pinballHostCache: PinballRuntimeHost | null = null;
  private _pinballHudHostCache: PinballHudHost | null = null;
  private _pointerHostCache: PointerHost | null = null;
  private _hitMaskHostCache: HitMaskHost | null = null;
  private _windowGeometryHostCache: WindowGeometryHost | null = null;
  private _shellBridgeHostCache: ShellBridgeHost | null = null;
  private _bubbleHostCache: BubblePositionHost | null = null;
  private _launcherHostCache: LauncherPositionHost | null = null;
  private _scaleRange: { minS: number; maxS: number } | null = null;
  private _tauriWindowMod: typeof import('@tauri-apps/api/window') | null = null;
  private _reduceMotionQuery: MediaQueryList | null = null;
  /** WebGL 上下文已丢失（回前台后整页重建恢复）。 */
  private _glContextLost = false;

  // 鼠标穿透命中掩码（Windows 壳）：低频把渲染结果缩成占用表上报给 Rust
  private _hitMaskCanvas: HTMLCanvasElement | null = null;
  private _hitMaskCtx: CanvasRenderingContext2D | null = null;
  private _hitMaskData: Uint8Array = new Uint8Array(0);
  private _hitMaskScratch: Uint8Array = new Uint8Array(0);
  private _hitMaskVersion = 0;
  private _hitMaskCols = 0;
  private _hitMaskRows = 0;
  private _hitMaskLastMs = 0;
  private _hitMaskSentMs = 0;
  private _hitMaskEmptyMs: number | null = null;
  private _hitMaskPendingRest = false;
  private _hitMaskGeometry = '';
  private _hitMaskSend: ((args: Record<string, unknown>) => void) | null = null;
  private _hitMaskInteracting = false;
  private _fullClickThrough = false;
  private _displayStateKey = '';
  private _displaySync: Promise<unknown> = Promise.resolve();

  // 设置
  // 嵌入网页固定用默认设置，不读写本机存档。
  private _settings: PetSettings = isEmbed
    ? { ...DEFAULT_SETTINGS, randomSpeech: true, randomSpeechMinutes: 1 } : loadSettings();
  /** 嵌入网页：舞台滚出视口时暂停渲染（IntersectionObserver 以顶层视口为准）。 */
  private _embedOffscreen = false;

  // 指针状态
  private _activePointerId: number | null = null;
  private _leftDown = false;
  private _dragCandidate = false;
  private _dragging = false;
  private _catEarsVisible: boolean | null = null;
  private _glassesVisible: boolean | null = null;
  private _boostUntil = 0;
  private _projection: CubismMatrix44 | null = null;
  /** 触摸端：本次按下走抚摸通道（头部区域），松开事件需对应回传。 */
  private _touchPetting = false;
  private _touchTapCandidate = false;
  /** Android 触摸的左键手势：不走前端拖动，只判断是否为轻点。 */
  private _touchClickCandidateActive = false;
  private _touchClickCandidate = false;
  private _downScreenX = 0;
  /** 按下点（视口坐标），拖动开始时换算成拎起支点。 */
  private _downClientX = 0;
  private _downClientY = 0;
  private _downScreenY = 0;
  private _lastScreenX = 0;
  private _lastScreenY = 0;
  private _lastMoveEventMs = 0;
  private _dragVelX = 0;
  private _dragVelY = 0;
  private _dragLastMoveMs = 0;
  private _nativeDragVelX = 0;
  private _nativeDragVelY = 0;
  private _nativeDragMoveMs = 0;
  private _hoverCursor = '';

  /** 渲染暂停（屏幕熄灭/后台，由壳或 visibilitychange 触发）。 */
  private _paused = false;

  /** 拖动判定阈值（CSS px）。 */
  private static readonly _dragThresholdPx = 5;
  /** 松手惯性滑行参数（CSS px/s、滑行时间常数、上限距离、停顿衰减）。 */
  private static readonly _inertiaMinSpeedPxPerSec = 120;
  private static readonly _inertiaTimeSec = 0.07;
  private static readonly _inertiaMaxDistCss = 64;
  private static readonly _inertiaStaleLimitMs = 120;
  private static readonly _inertiaStaleTauMs = 45;
  /** 触屏轻点容差（CSS px）：快速点按时手指滚动/抬手偏移常超过 5px，仍应算点击。 */
  private static readonly _touchTapTolerancePx = 16;
  private static readonly _interactiveCursorAreas = new Set([
    'ear_left', 'ear_right', 'hand', 'tablet', 'tie', 'cheek_left', 'cheek_right', 'mouth', 'face',
  ]);

  /** 松手贴边感应带（CSS px）。 */
  private static readonly _snapZonePx = 48;

  /**
   * 渲染动作余量：模型渲染尺寸 = 视口 / 1.39，不改变用户窗口缩放设置。
   * 正式 Core 的全部 17 动作×14 表情×极端注视/切换矩阵（含情绪符号及其动效）：需求 1.3152，
   * 乘 1.05 安全系数后需 1.3809，取 1.39（测量方法与演变见 docs/ACTIONS.md）。
   */
  private static readonly _renderMarginRatio = 1.39;
  /** 聊天入口与脚底的固定间隙（CSS px）。 */
  private static readonly _launcherGapCss = 6;

  /** 窗口尺寸余量：窗口 = 675×scale × 1.18（对齐 Flutter ComputeTargetPixelSize）。 */
  private static readonly _windowMarginRatio = 1.18;

  /** 悬浮窗静态头顶所需的气泡空间（CSS px，含画布已有顶部余量，≈3 行气泡 + 间隙）。 */
  private static readonly _WRAP_BUBBLE_BAND = 116;
  /**
   * 独立原生气泡下的安卓悬浮窗紧凑边距（相对静态包围盒宽/高的比例）：
   * 正式 Core 全量矩阵（4104 场景 / 1,173,888 帧，15/30/60fps）实测最大越界：
   * 左 15.99%、右 11.32%、顶 9.01%、底 1.50%；乘 1.05 安全系数后至少需水平 16.78%、顶 9.46%、底 1.58%。
   * 取水平对称 17%（兼容 CSS 镜像翻转）、顶部 10%、底部 2%（拎起拉长与摆角由 liftMatrix 自动钳在画布内），
   * 相比旧的对称 1.39×1.39 窗口减少约 46% 无效透明边距，并消除脚底大块空区与头顶气泡重叠。
   */
  private static readonly _wrapPadX = 0.17;
  private static readonly _wrapPadTop = 0.1;
  private static readonly _wrapPadBottom = 0.02;

  /** 旧 Android 壳保留 DOM 气泡路径；新壳不再为气泡扩大人物外窗。 */
  private _hasNativeBubble(): boolean {
    return this._wrapWindow && platform === 'android' && typeof androidShell()?.setDialogueBubble === 'function';
  }

  /** 气泡适配缓存：文本/视口变化时重算字号与换行（见 _positionBubble）。 */
  private _bubbleFitKey = '';
  private _bubbleFitH = 0;
  private _bubbleFitW = 0;

  /** 鼠标穿透掩码列数（行数按窗口纵横比推导）。 */
  /** 原生穿透掩码列数：48 列时一格 ≈ 8 CSS px，头顶发梢旁的整格透明区也会被吞点击。 */
  private static readonly _hitMaskCols = 96;

  /** 掩码 alpha 阈值（0-255）：低于视为透明像素。 */
  private static readonly _hitMaskAlphaThreshold = 16;

  /** 帧率上限。URL 参数 ?fps=60 可调，默认 30（与待机行为一致）。 */
  private _fpsCap: number;
  /** URL/默认帧率（省电模式相对此值下调）。 */
  private readonly _baseFpsCap: number;

  public constructor() {
    const fps = Number(new URLSearchParams(location.search).get('fps'));
    this._baseFpsCap = fps > 0 ? fps : 30;
    this._fpsCap = this._baseFpsCap;
  }

  public initialize(): boolean {
    const stage = document.getElementById('stage');
    this._canvas = document.createElement('canvas');
    stage.appendChild(this._canvas);

    // 悬浮窗：窗口逐帧包裹角色剪影，透明区域不挡下层触摸（真穿透）。
    this._wrapWindow = isAndroidOverlay();
    // 旧壳 DOM 气泡的行数钳制；支持独立窗口时只借用它的样式与会话状态。
    if (this._wrapWindow) document.body.classList.add('overlay-wrap');
    // 页面重载时也清掉上一次 JS 会话留下的原生气泡。
    if (this._hasNativeBubble()) androidShell().setDialogueBubble('{"text":""}');
    document.body.classList.toggle('android-main', platform === 'android' && !this._wrapWindow);
    if (platform === 'android' && !this._wrapWindow) this._pinMainStageHeight();
    // 模型加载和上下文重建期间也立即恢复显示策略，不等待资源下载完成。
    this._applyPetDisplay(this._settings);

    this._gl = this._canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      // Live2D 边缘来自贴图 alpha，MSAA 几乎不起作用；移动端 dpr≥2 下多重采样
      // 是整屏填充率的主要开销之一，安卓关掉。
      antialias: platform !== 'android',
      // Windows 窗口缩放过程中系统会重合成上一帧：preserve=false 时呈现后缓冲失效，
      // 合成到的是黑/白闪帧；true 让旧帧被拉伸显示直到新一帧就绪。
      // Android 不缩放外窗，而保留缓冲在移动端分块 GPU 上每帧多一次整屏拷贝；
      // 悬浮窗命中掩码在 _render 同一任务内读取画布，不依赖保留缓冲。
      preserveDrawingBuffer: platform !== 'android',
    }) as WebGL2RenderingContext;
    if (!this._gl) {
      console.error('[pet] WebGL2 not available');
      return false;
    }
    this._frameBuffer = this._gl.getParameter(
      this._gl.FRAMEBUFFER_BINDING
    );

    // 触摸端：禁止浏览器把拖动识别为滚动手势（会 pointercancel 掉拖动/抚摸的事件流）
    // 嵌入网页保留竖向滑动给页面滚动；横向往返抚摸照常识别。
    this._canvas.style.touchAction = isEmbed ? 'pan-y' : 'none';
    this._canvas.style.userSelect = 'none';
    this._canvas.style.webkitUserSelect = 'none';

    // WebGL 上下文丢失（Android 长时间后台表面被销毁）：
    // 纹理/着色器不可就地恢复，回前台后整页重建（位置/设置均已持久化）。
    this._canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault(); // 允许系统触发 restored；统一走整页重建
      this._glContextLost = true;
    });
    this._canvas.addEventListener('webglcontextrestored', () => {
      this._reloadAfterContextLoss();
    });

    // 悬浮窗：模型就绪前先把窗口摆到正确位置/近似尺寸——
    // 服务一拉起窗口立即就位，内容加载完成后只是精修（秒开观感）
    if (this._wrapWindow) {
      this._refreshShellMetrics();
      if (this._originUnset() && this._screenW > 0) {
        this._originCssX = this._screenW * 0.9;
        this._originCssY = this._screenH * 0.45;
      }
      this._applyWindowSettingsAndroid(this._settings, true);
      this._syncWrapWindow();
    }

    // 用 ResizeObserver 缓存画布与聊天入口布局矩形，消除 30–60fps 热循环中每帧 getBoundingClientRect 回流。
    if (typeof ResizeObserver !== 'undefined') {
      const markDirty = () => {
        this._canvasRectDirty = true;
        this._launcherRectDirty = true;
      };
      this._canvasResizeObserver = new ResizeObserver(markDirty);
      this._canvasResizeObserver.observe(this._canvas);
      if (this._canvas.parentElement) this._canvasResizeObserver.observe(this._canvas.parentElement);
      window.addEventListener('resize', markDirty);
    }

    // 不在 resize 事件里改画布尺寸：设置 canvas.width 会清空缓冲，
    // 若下一帧渲染前被合成器取样就是闪帧。改为渲染帧内同步（见 _frame）。
    this._resizeCanvas();

    // Tauri 环境探测（浏览器 dev 下静默降级）
    import('@tauri-apps/api/window')
      .then((m) => {
        this._tauriWindow = m.getCurrentWindow();
        // 启动即暖窗口位置缓存：否则首次拖动的前几帧会把窗口拉向 (0,0)
        this._syncWindowMetrics();
        this._tauriWindow.onMoved(() => {
          if (!this._dragging && !this._windowMoveTask && !this._pinball?.active) this._syncWindowMetrics();
        }).catch(() => {});
        this._tauriWindow.onScaleChanged(({ payload }) => {
          this._scaleFactor = payload.scaleFactor;
          this._syncWindowMetrics();
        }).catch(() => {});
      })
      .catch(() => {
        this._tauriWindow = null;
      });

    // 鼠标穿透命中表（Windows 壳）：位打包传输剪影，剪影未变的心跳/状态更新 0 字节发送
    if (platform === 'tauri') {
      import('@tauri-apps/api/core')
        .then((m) => {
          this._hitMaskSend = createTauriHitMaskSender((cmd, args) => m.invoke(cmd, args));
        })
        .catch(() => {
          this._hitMaskSend = null;
        });
    }

    CubismFramework.startUp();
    CubismFramework.initialize();
    return true;
  }

  public async loadModel(model3JsonUrl: string): Promise<void> {
    this._shellActionsReady = false;
    // 先尝试安装监听；IPC 故障不应阻断本地模型和互动。
    try {
      await this._wireSettingsSync();
      this._shellSyncNotice?.remove();
      this._shellSyncNotice = null;
    } catch (error) {
      console.error('[pet] shell event registration failed', error);
      this._shellSyncNotice = showStartupNotice('pet-shell-sync-error',
        '设置/托盘同步暂不可用，桌宠本地互动仍可使用。', error, async () => {
          await this._wireSettingsSync();
          this._shellSyncNotice = null;
        });
    }
    const response = await fetch(model3JsonUrl);
    const buffer = await response.arrayBuffer();
    const homeDir = model3JsonUrl.substring(
      0,
      model3JsonUrl.lastIndexOf('/') + 1
    );

    this._model = new PetModel();
    await this._model.loadFromSetting(buffer, buffer.byteLength, homeDir, {
      gl: this._gl,
      frameBuffer: this._frameBuffer,
      shaderPath: assetUrl('/shaders/'),
    });

    // 逻辑层装配
    await Promise.all([this._reactions.load(), this._hitAreas.load()]);
    const stage = document.getElementById('stage');
    this._androidBubble?.hide();
    this._bubble = new DialogueBubble(stage);
    const shell = this._hasNativeBubble() ? androidShell() : null;
    this._androidBubble = shell
      ? new AndroidDialogueBubble(shell.setDialogueBubble.bind(shell)) : null;
    // 保留 DOM 会话/分页状态与 CSS 样式来源，但不在人物窗口里绘制第二份气泡。
    if (this._androidBubble) this._bubble.el.style.visibility = 'hidden';
    this._interaction = new InteractionService({
      hitAreas: this._hitAreas,
      getTarget: () => (this._model?.isReady() ? this._model : null),
      reactions: this._reactions,
      host: {
        canSpeak: (urgent) => urgent ? this._canForceReactionSpeech()
          : (!this._chatHoldsSpeech() && this._coordination.canSpeak('interaction')),
        speak: (line, opts) => this._speak(line, 'interaction', opts?.urgent),
        express: (name, line) => this._expressForReaction(name, line),
        playMotion: (name) => this._playMotion(name),
      },
      pettingHost: { isDialogueActive: () => this._bubble?.isActive ?? false },
      persistence: {
        load: () => loadDailyInteractionStats(),
        save: (stats) => saveDailyInteractionStats(stats),
      },
      onInteraction: (ev: PetInteractionEvent) => this._ai?.emitInteraction(ev),
      onHaptic: (pulse) => {
        if (platform !== 'android') return;
        try {
          androidShell()?.vibrate?.(Math.round(pulse.durationMs), Math.round(pulse.amplitude));
        } catch {
          // 旧版壳桥未注入 vibrate 时静默跳过
        }
      },
    });

    this._behavior = new BehaviorService(() =>
      this._model?.isReady() ? this._model : null
    );
    this._behavior.canIdle = () => !this._pinball?.active && this._coordination.canIdle();
    this._behavior.onRandomSpeech = () => this._playRandom();
    this._behavior.start();
    if (this._paused) this._behavior.stop();

    // 状态引擎（默认表情 + 待机动作池；手动优先，自动跟随时段）+ AI 对外 API
    // 手动状态跨 WebView/重启保持：安卓悬浮窗与主界面是两个页面，共用同一份存档。
    this._stateEngine = new StateEngine(this._model, undefined, PetApp._savedManualState());
    this._ai = new PetAI({
      model: () => (this._model?.isReady() ? this._model : null),
      stateEngine: () => this._stateEngine,
      playAction: (name, opts) => this._playAction(name, opts),
      actionNames: () => {
        const motions = new Set(this._model?.getMotionNames() ?? []);
        return ACTIONS.filter(a => a.kind === 'procedural' || motions.has(a.name)).map(a => a.name);
      },
      coordinationState: () => this._coordinationState(),
      gazeReleased: () => this._behavior?.gazeReleased ?? false,
      headPettingCountToday: () => this._interaction?.petting.dailyState.headPettingCountToday ?? 0,
    });
    this._behavior.setState(this._stateEngine.current.name);
    this._stateEngine.onChanged((state, previous) => {
      this._behavior?.setState(state.name);
      this._broadcastState(state.name, state.manual);
      this._ai?.emitState(state.name, state.manual, previous);
    });
    this._stateTimer = setInterval(() => this._stateEngine?.tick(), 60_000);
    if (typeof window !== 'undefined') {
      (window as unknown as Record<string, unknown>).petAI = this._ai;
    }

    this._initializeChat();
    this._wirePointerEvents();
    this._startLoop();
    console.log('[pet] model + logic layer ready');

    // 悬浮窗首次启动（未保存过位置）：默认停在屏幕右下习惯位
    if (this._wrapWindow) {
      this._refreshShellMetrics();
      console.log(
        `[pet] wrap metrics: inner=${window.innerWidth}x${window.innerHeight} ` +
          `dpr=${window.devicePixelRatio} screen=${this._screenW}x${this._screenH}`
      );
      if (this._originUnset()) {
        this._originCssX = this._screenW * 0.9;
        this._originCssY = this._screenH * 0.45;
      }
    }

    // 首次启动：默认缩放取设置页滑杆的 40%，已有存档则尊重用户设置
    if (!hasSavedSettings()) {
      const defaultScale = await this._defaultScale();
      if (defaultScale != null) this._settings.scale = defaultScale;
    }

    // 启动时全量应用设置（含窗口位置/缩放/置顶恢复）
    this.applySettings(this._settings, true);
    this._flushPendingShellActions();
  }

  // ---------- 设置 ----------

  public get settings(): PetSettings {
    return this._settings;
  }

  /**
   * 设备允许的缩放范围：尺寸不超过当前显示器逻辑工作区，避免大到无法操作；
   * 这是尺寸上限，不是位置钳制，窗口位置仍可在工作区之外。
   */
  private _scaleLimitsFrom(
    mon: import('@tauri-apps/api/window').Monitor | null,
    baseW: number,
    baseH: number
  ): { minS: number; maxS: number } | null {
    if (!mon) return null;
    const logW = mon.workArea.size.width / mon.scaleFactor;
    const logH = mon.workArea.size.height / mon.scaleFactor;
    return {
      minS: Math.max(56 / baseW, 72 / baseH),
      maxS: Math.min(logW / baseW, logH / baseH),
    };
  }

  private _updateDesktopScaleRange(
    mon: import('@tauri-apps/api/window').Monitor | null | undefined,
  ): void {
    if (!mon) return;
    const logW = mon.workArea.size.width / mon.scaleFactor;
    const logH = mon.workArea.size.height / mon.scaleFactor;
    if (logW > 0 && logH > 0 && typeof scaleRangeFor === 'function') {
      this._scaleRange = scaleRangeFor(logW, logH);
    }
  }

  private _currentScaleRange(): { minS: number; maxS: number } {
    if (platform === 'android' && this._screenW > 0 && this._screenH > 88
      && typeof scaleRangeFor === 'function') {
      return scaleRangeFor(this._screenW, this._screenH - 88);
    }
    return this._scaleRange ?? { minS: 0.15, maxS: 2 };
  }

  /**
   * 猫耳显隐：部件淡入淡出；隐藏时耳朵命中区让给头部、耳朵相关台词停用，
   * 正在进行的耳朵反应平滑收回。启动恢复一步落定，不播放淡变。
   */
  private _applyCatEars(visible: boolean, immediate: boolean): void {
    const changed = this._catEarsVisible !== visible;
    // 首次应用一步落定；之后重复同步同一值不打断正在进行的淡变。
    const snap = immediate || this._catEarsVisible === null;
    this._catEarsVisible = visible;
    this._model?.setCatEarsVisible?.(visible, snap);
    for (const id of ['ear_left', 'ear_right']) {
      if (visible) this._hitAreas?.disabled?.delete(id);
      else this._hitAreas?.disabled?.add(id);
    }
    this._reactions?.setExcludedTags?.(visible ? [] : ['ears']);
    if (changed && !visible) this._interaction?.procedural.cancelAll();
  }

  /** 黑框眼镜显隐：常驻饰品控制；启动恢复一步落定，不播放淡变。 */
  private _applyGlasses(visible: boolean, immediate: boolean): void {
    const snap = immediate || this._glassesVisible === null;
    this._glassesVisible = visible;
    this._model?.setGlassesVisible?.(visible, snap);
  }

  /** The overlay only runs local interactions; all network conversation lives in the main page. */
  private _initializeChat(): void {
    initializeChat(this._shellBridgeHost());
  }

  public handleBack(): boolean {
    return this._chatView?.handleBack() ?? false;
  }

  /** 当前窗口基准尺寸（模型加载后用实测包围盒，否则用默认比例）。 */
  private _baseWindowSize(): { baseW: number; baseH: number } {
    const baseH = 675 * PetApp._windowMarginRatio;
    const baseW =
      baseH *
      (this._model?.isReady() ? this._model.boundsAspect : 512 / 768);
    return { baseW, baseH };
  }

  /**
   * 异步查询设备缩放范围（托盘「切换尺寸」用）。
   * 查不到显示器时回退到与设置页一致的默认范围 [0.15, 2.0]。
   */
  private async _deviceScaleRange(): Promise<{ minS: number; maxS: number }> {
    try {
      const m = await import('@tauri-apps/api/window');
      let mon: import('@tauri-apps/api/window').Monitor | null = null;
      try {
        mon = (await m.currentMonitor()) ?? (await m.primaryMonitor());
      } catch {
        mon = null;
      }
      this._updateDesktopScaleRange(mon);
      const { baseW, baseH } = this._baseWindowSize();
      return (
        this._scaleLimitsFrom(mon, baseW, baseH) ?? { minS: 0.15, maxS: 2.0 }
      );
    } catch {
      return { minS: 0.15, maxS: 2.0 };
    }
  }

  /**
   * 首次启动（无本地存档）的默认缩放：换算成设置页滑杆的 40%。
   * 范围按工作区逻辑尺寸推导（与设置页同一公式）；取不到屏幕尺寸时返回 null。
   */
  private async _defaultScale(): Promise<number | null> {
    let screenW = 0;
    let screenH = 0;
    if (platform === 'android') {
      try {
        const m = JSON.parse(androidShell()?.getMetrics() ?? '') as {
          screenW: number;
          screenH: number;
        };
        screenW = m.screenW;
        screenH = m.screenH - 88; // 安卓底部系统栏
      } catch {
        return null;
      }
    } else if (platform === 'tauri') {
      try {
        const m = await import('@tauri-apps/api/window');
        const mon = (await m.currentMonitor()) ?? (await m.primaryMonitor());
        if (!mon) return null;
        this._updateDesktopScaleRange(mon);
        screenW = mon.workArea.size.width / mon.scaleFactor;
        screenH = mon.workArea.size.height / mon.scaleFactor;
      } catch {
        return null;
      }
    } else {
      return null;
    }
    if (!(screenW > 0 && screenH > 0)) return null;
    const { minS, maxS } = scaleRangeFor(screenW, screenH);
    return percentToScale(DEFAULT_SCALE_PERCENT, minS, maxS);
  }

  /** 托盘「切换尺寸」：在设备范围内按最小→中点→最大等步长循环。 */
  private async _cycleSize(): Promise<void> {
    const { minS, maxS } = await this._deviceScaleRange();
    const next = nextSizePreset(this._settings.scale, minS, maxS);
    this.applySettings({ ...this._settings, scale: next }, false);
    this._broadcastSettings();
  }

  /**
   * 应用设置。restoreWindow=true 时恢复保存的窗口位置（仅启动）。
   * 窗口操作需要 Tauri 环境，浏览器 dev 下静默跳过。
   */
  public applySettings(s: PetSettings, restoreWindow = false): void {
    this._cancelSnapAnimation();
    // 主界面不拥有悬浮窗位置：后台期间另一 WebView 可能已保存新坐标，不能回写本实例的旧快照。
    if (platform === 'android' && !this._wrapWindow) {
      const latest = loadSettings();
      s = { ...s, posX: latest.posX, posY: latest.posY };
    } else if (!restoreWindow && this._settings) {
      // 设置页可能携带过期坐标；非启动请求只改变设置，不覆盖最近已确认的位置。
      s = { ...s, posX: this._settings.posX, posY: this._settings.posY };
    }
    this._settings = s;
    this._applyPetDisplay(s);
    const positionRevision = this._windowPositionRevision ?? 0;
    const revision = ++this._windowSettingsRevision;
    const restoredPosition = restoreWindow && typeof s.posX === 'number' && Number.isFinite(s.posX)
      && typeof s.posY === 'number' && Number.isFinite(s.posY)
      ? { x: s.posX, y: s.posY } : null;
    if (!isEmbed) saveSettings(s);

    // 行为层
    if (this._behavior) {
      this._behavior.autoActions = s.autoActions;
      this._behavior.randomSpeechEnabled = s.randomSpeech;
      this._behavior.randomSpeechIntervalMinutes = s.randomSpeechMinutes;
      this._behavior.mirrorX = s.mirror;
      this._behavior.refreshRandomSpeech();
    }
    // 省电模式：15fps（相对 URL/默认帧率下调，设置页切换实时生效）
    this.setFpsCap(s.batterySaver ? 15 : this._baseFpsCap);
    this._hitAreas.mirrored = s.mirror;
    this.setMirrored(s.mirror);
    this._applyCatEars(s.showCatEars, restoreWindow);
    this._applyGlasses(s.showGlasses, restoreWindow);
    this._syncChatLauncherVisible();
    this._chatView?.setLauncherEnabled(s.showChatButton);

    // 舞台背景（Android 主界面与 Web 预览舞台；悬浮窗、桌面透明桌宠与官网嵌入页不加载背景）
    if ((platform === 'android' && !this._wrapWindow) || (platform === 'web' && !isEmbed)) {
      if (!this._chatBackground && typeof ChatBackgroundLayer === 'function') {
        this._chatBackground = new ChatBackgroundLayer({
          surface: 'stage',
          onActiveChange: (active) => {
            document.body?.classList?.toggle?.('with-chat-bg', active);
          },
        });
      }
      const key = `${s.chatBackground}:${s.chatBackgroundRev ?? 0}:${s.chatBackgroundDim}`;
      if (this._chatBackground && key !== this._chatBackgroundKey) {
        this._chatBackgroundKey = key;
        void this._chatBackground.apply(s.chatBackground, s.chatBackgroundDim);
      }
      this._syncBackgroundMotion();
    }

    // 窗口层
    if (!s.pinballMode && this._pinball?.bouncing) {
      this._pinball.stopBouncing();
      this._stopAndroidPinballSync();
      this._rectDirty = true;
    }
    if (platform === 'android') {
      this._applyWindowSettingsAndroid(s, restoreWindow);
      return;
    }
    const win = this._tauriWindow;
    if (win) {
      win.setAlwaysOnTop(s.alwaysOnTop).catch(() => {});
      // 设置页改置顶后托盘勾选要跟上（托盘自己点击时值本就一致，重复写入无副作用）。
      void import('@tauri-apps/api/core')
        .then(m => m.invoke('sync_top_menu', { checked: s.alwaysOnTop }))
        .catch(() => {});
      // 游戏模式 / 弹球模式快捷键与托盘勾选同步（成对同步避免迁移或互换时中间态冲突）。
      void import('@tauri-apps/api/core')
        .then(m => {
          void m.invoke('sync_mode_hotkeys', {
            gameHotkey: s.gameModeHotkey,
            pinballHotkey: s.pinballModeHotkey,
          }).catch(e => console.warn('Failed to register mode hotkeys', e));
          void m.invoke('sync_pinball_menu', { checked: s.pinballMode === true }).catch(() => {});
        })
        .catch(() => {});
      if (restoreWindow || !this._deskCapacityReady) {
        this._deskScale = null;
        this._queueWindowGeometry(() => this._withHiddenPage(async () => {
          // 原生尺寸改变前就按舞台布局，WebView2 的旧位图帧被隐藏遮住。
          this._deskCapacityReady = true;
          await this._applyDesktopGeometry(s, revision, positionRevision, restoredPosition);
        }), 'Failed to apply pet window settings');
        return;
      }
      // 外窗容量已定：缩放、镜像只改窗内舞台，不触碰原生窗口。
      if (this._canAnimateScale(null)) this._setDesktopScaleTarget(s.scale);
      else { this._deskScale = null; this._persistDesktopPos(); this._syncChatAnchor(); }
    }
  }

  private _windowGeometryHost(): WindowGeometryHost {
    if (this._windowGeometryHostCache) return this._windowGeometryHostCache;
    const app = this;
    return (this._windowGeometryHostCache = {
      get platform() { return platform; },
      get wrapWindow() { return app._wrapWindow; },
      get tauriWindow() { return app._tauriWindow; },
      get settings() { return app._settings; },
      get modelReady() { return Boolean(app._model?.isReady?.()); },
      get modelBoundsH() { return app._model?.boundsH ?? 1; },
      get modelBoundsAspect() { return app._model?.boundsAspect ?? 512 / 768; },
      get chatViewOpen() { return Boolean(app._chatView?.isOpen); },
      get hasNativeBubble() { return app._hasNativeBubble(); },
      get pinball() { return app._pinball; },
      get dragging() { return app._dragging; },
      get nativeDragging() { return app._nativeDragging; },
      get deskCapacityReady() { return app._deskCapacityReady; },
      get hasDeskScale() { return Boolean(app._deskScale); },
      get dpr() { return app._dpr; },
      get snapZonePx() { return PetApp._snapZonePx; },
      get windowMarginRatio() { return PetApp._windowMarginRatio; },
      get renderMarginRatio() { return PetApp._renderMarginRatio; },
      get wrapBubbleBand() { return PetApp._WRAP_BUBBLE_BAND; },
      get winPhysX() { return app._winPhysX; },
      set winPhysX(v) { app._winPhysX = v; },
      get winPhysY() { return app._winPhysY; },
      set winPhysY(v) { app._winPhysY = v; },
      get scaleFactor() { return app._scaleFactor; },
      set scaleFactor(v) { app._scaleFactor = v; },
      get metricsSynced() { return app._metricsSynced; },
      set metricsSynced(v) { app._metricsSynced = v; },
      get originCssX() { return app._originCssX; },
      set originCssX(v) { app._originCssX = v; },
      get originCssY() { return app._originCssY; },
      set originCssY(v) { app._originCssY = v; },
      get contentScaleCss() { return app._contentScaleCss; },
      set contentScaleCss(v) { app._contentScaleCss = v; },
      get appliedRectX() { return app._appliedRectX; },
      set appliedRectX(v) { app._appliedRectX = v; },
      get appliedRectY() { return app._appliedRectY; },
      set appliedRectY(v) { app._appliedRectY = v; },
      get appliedRectW() { return app._appliedRectW; },
      set appliedRectW(v) { app._appliedRectW = v; },
      get appliedRectH() { return app._appliedRectH; },
      set appliedRectH(v) { app._appliedRectH = v; },
      get rectInited() { return app._rectInited; },
      set rectInited(v) { app._rectInited = v; },
      get rectDirty() { return app._rectDirty; },
      set rectDirty(v) { app._rectDirty = v; },
      get screenW() { return app._screenW; },
      set screenW(v) { app._screenW = v; },
      get screenH() { return app._screenH; },
      set screenH(v) { app._screenH = v; },
      get snapAnimToken() { return app._snapAnimToken; },
      set snapAnimToken(v) { app._snapAnimToken = v; },
      get snapAnimation() { return app._snapAnimation; },
      set snapAnimation(v) { app._snapAnimation = v; },
      get nativeSnapping() { return app._nativeSnapping; },
      set nativeSnapping(v) { app._nativeSnapping = v; },
      get androidPinballActive() { return app._androidPinballActive; },
      set androidPinballActive(v) { app._androidPinballActive = v; },
      get pinballBoundsCss() { return app._pinballBoundsCss; },
      set pinballBoundsCss(v) { app._pinballBoundsCss = v; },
      get scaleTween() { return app._scaleTween; },
      set scaleTween(v) { app._scaleTween = v; },
      get windowSettingsRevision() { return app._windowSettingsRevision; },
      set windowSettingsRevision(v) { app._windowSettingsRevision = v; },
      get windowSettingsTask() { return app._windowSettingsTask; },
      set windowSettingsTask(v) { app._windowSettingsTask = v; },
      get windowGeometryPending() { return app._windowGeometryPending; },
      set windowGeometryPending(v) { app._windowGeometryPending = v; },
      get windowGeometryRevision() { return app._windowGeometryRevision; },
      set windowGeometryRevision(v) { app._windowGeometryRevision = v; },
      get windowPositionRevision() { return app._windowPositionRevision; },
      set windowPositionRevision(v) { app._windowPositionRevision = v; },
      get windowPositionKind() { return app._windowPositionKind; },
      set windowPositionKind(v) { app._windowPositionKind = v; },
      get windowResizeRecovery() { return app._windowResizeRecovery; },
      set windowResizeRecovery(v) { app._windowResizeRecovery = v; },
      get windowGeometryError() { return app._windowGeometryError; },
      set windowGeometryError(v) { app._windowGeometryError = v; },
      get windowResizeRemainder() { return app._windowResizeRemainder; },
      set windowResizeRemainder(v) { app._windowResizeRemainder = v; },
      get windowMoveTask() { return app._windowMoveTask; },
      set windowMoveTask(v) { app._windowMoveTask = v; },
      getAndroidShell: () => androidShell(),
      loadTauriWindow: () => import('@tauri-apps/api/window'),
      loadTauriCore: () => import('@tauri-apps/api/core'),
      saveSettings: (s) => saveSettings(s),
      getStaticBounds: () => app._model?.getStaticBounds?.() ?? null,
      baseWindowSize: () => app._baseWindowSize(),
      scaleLimitsFrom: (mon, baseW, baseH) => app._scaleLimitsFrom(mon, baseW, baseH),
      updateDesktopScaleRange: (mon) => app._updateDesktopScaleRange(mon),
      stageRect: (scale, winW, winH, unit, mirror) => app._stageRect(scale, winW, winH, unit, mirror),
      physStageRect: (size) => app._physStageRect(size),
      physPinballContentRect: (size) => app._physPinballContentRect(size),
      windowFootOffset: (size, mirror, chatOpen) => app._windowFootOffset(size, mirror, chatOpen),
      fixedWindowRect: () => app._fixedWindowRect(),
      scaleTweenValue: () => app._scaleTweenValue(),
      originUnset: () => app._originUnset(),
      refreshShellMetrics: () => app._refreshShellMetrics(),
      queueWindowGeometry: (op, label) => app._queueWindowGeometry(op, label),
      setWindowPositionVerified: (pos) => app._setWindowPositionVerified(pos),
      rebaseWindowPosition: (target, before, rev) => app._rebaseWindowPosition(target, before, rev),
      submitWindowPos: () => app._submitWindowPos(),
      persistDesktopPos: (size) => app._persistDesktopPos(size),
      persistWrapOrigin: (x, y) => app._persistWrapOrigin(x, y),
      syncChatAnchor: (known) => app._syncChatAnchor(known),
      refreshDesktopCapacity: () => app._refreshDesktopCapacity(),
      cancelSnapAnimation: () => app._cancelSnapAnimation(),
      showSnapHint: (edges) => app._showSnapHint(edges),
      sampleReleaseVelocity: (vx, vy, lastMoveMs) => app._sampleReleaseVelocity(vx, vy, lastMoveMs),
      computeReleaseInertia: (vx, vy, lastMoveMs) => app._computeReleaseInertia(vx, vy, lastMoveMs),
      willLaunchPinball: (vx, vy) => app._willLaunchPinball(vx, vy),
      startPinballDesktop: (xCss, yCss, vxCss, vyCss, sf, bounds) =>
        app._startPinballDesktop(xCss, yCss, vxCss, vyCss, sf, bounds),
      startPinballAndroid: (vxCss, vyCss) =>
        startPinballAndroid(app._pinballHost(), vxCss, vyCss, app._screenW, app._screenH, app._contentScaleCss),
      get dragVelX() { return app._dragVelX; },
      get dragVelY() { return app._dragVelY; },
      get dragLastMoveMs() { return app._dragLastMoveMs; },
    });
  }

  private _shellBridgeHost(): ShellBridgeHost {
    if (this._shellBridgeHostCache) return this._shellBridgeHostCache;
    const app = this;
    return (this._shellBridgeHostCache = {
      get platform() { return platform; },
      get isEmbed() { return isEmbed; },
      get wrapWindow() { return app._wrapWindow; },
      get canvas() { return app._canvas; },
      get settings() { return app._settings; },
      get paused() { return app._paused; },
      get dragging() { return app._dragging; },
      set dragging(v) { app._dragging = v; },
      get leftDown() { return app._leftDown; },
      set leftDown(v) { app._leftDown = v; },
      get modelReady() { return Boolean(app._model?.isReady?.()); },
      get modelMotionNames() { return app._model?.getMotionNames() ?? []; },
      get ai() { return app._ai; },
      get interaction() { return app._interaction; },
      get behavior() { return app._behavior; },
      get lift() { return app._lift; },
      get bubble() { return app._bubble; },
      get remoteChat() { return app._remoteChat; },
      set remoteChat(v) { app._remoteChat = v; },
      get chatLauncher() { return app._chatLauncher; },
      set chatLauncher(v) {
        app._chatLauncher = v;
        app._launcherRectDirty = true;
        if (v) app._canvasResizeObserver?.observe(v);
      },
      get chat() { return app._chat; },
      set chat(v) { app._chat = v; },
      get chatView() { return app._chatView; },
      set chatView(v) { app._chatView = v; },
      get chatPerformance() { return app._chatPerformance; },
      set chatPerformance(v) { app._chatPerformance = v; },
      get hitMaskLastMs() { return app._hitMaskLastMs; },
      set hitMaskLastMs(v) { app._hitMaskLastMs = v; },
      get settingsSyncTask() { return app._settingsSyncTask; },
      set settingsSyncTask(v) { app._settingsSyncTask = v; },
      get settingsSyncListeners() { return (app._settingsSyncListeners ??= new Set<string>()); },
      get globalMouse() { return app._globalMouse; },
      set globalMouse(v) { app._globalMouse = v; },
      get fullClickThrough() { return app._fullClickThrough; },
      set fullClickThrough(v) { app._fullClickThrough = v; },
      get displayStateKey() { return app._displayStateKey; },
      set displayStateKey(v) { app._displayStateKey = v; },
      get displaySync() { return app._displaySync; },
      set displaySync(v) { app._displaySync = v; },
      get shellActionsReady() { return app._shellActionsReady; },
      set shellActionsReady(v) { app._shellActionsReady = v; },
      get pendingShellActions() { return (app._pendingShellActions ??= []); },
      get nativeDragging() { return app._nativeDragging; },
      set nativeDragging(v) { app._nativeDragging = v; },
      get nativeDragVelX() { return app._nativeDragVelX; },
      set nativeDragVelX(v) { app._nativeDragVelX = v; },
      get nativeDragVelY() { return app._nativeDragVelY; },
      set nativeDragVelY(v) { app._nativeDragVelY = v; },
      get nativeDragMoveMs() { return app._nativeDragMoveMs; },
      set nativeDragMoveMs(v) { app._nativeDragMoveMs = v; },
      get liftPivot() { return app._liftPivot; },
      set liftPivot(v) { app._liftPivot = v; },
      get pinballCaughtPointerId() { return app._pinballCaughtPointerId; },
      set pinballCaughtPointerId(v) { app._pinballCaughtPointerId = v; },
      get dragCandidate() { return app._dragCandidate; },
      set dragCandidate(v) { app._dragCandidate = v; },
      get originCssX() { return app._originCssX; },
      set originCssX(v) { app._originCssX = v; },
      get originCssY() { return app._originCssY; },
      set originCssY(v) { app._originCssY = v; },
      get appliedRectX() { return app._appliedRectX; },
      set appliedRectX(v) { app._appliedRectX = v; },
      get appliedRectY() { return app._appliedRectY; },
      set appliedRectY(v) { app._appliedRectY = v; },
      getAndroidShell: () => androidShell(),
      loadTauriCore: () => import('@tauri-apps/api/core'),
      loadTauriEvent: () => import('@tauri-apps/api/event'),
      loadSettings: () => loadSettings(),
      clampPetOpacity: (v) => clampPetOpacity(v),
      createChatDeps: (storage) => {
        const chat = new ChatController({
          label: '未连接',
          async *reply(): AsyncGenerator<never> {
            throw new Error('请先连接 Misskey。');
          },
        });
        return {
          chat,
          createPerformance: (opts) => new ChatPerformance(opts),
          createView: (onToggle) => new ChatView(chat, new MskAuth(storage), onToggle, storage),
        };
      },
      applySettings: (s, restore) => app.applySettings(s, restore),
      broadcastSettings: () => app._broadcastSettings(),
      syncChatLauncherVisible: () => app._syncChatLauncherVisible(),
      onShellAction: (p) => app.onShellAction(p),
      cycleSize: () => app._cycleSize(),
      resetPosition: () => app.resetPosition(),
      setPinballMode: (enabled) => app._setPinballMode(enabled),
      playRandom: (source) => app._playRandom(source),
      cancelPinball: () => app._cancelPinball(),
      hidePinballCatchHud: (immediate) => app._hidePinballCatchHud(immediate),
      capturePinballCatch: () => app._capturePinballCatch(),
      cancelSnapAnimation: () => app._cancelSnapAnimation(),
      cancelInteraction: () => app._cancelInteraction(),
      resetDragState: () => app._resetDragState(),
      publishHitMask: () => app._publishHitMask(),
      activity: () => app._coordination.activity(),
      modelPointAt: (x, y) => app._modelPointAt(x, y),
      wrapToRefNorm: (x, y) => app._wrapToRefNorm(x, y),
      sampleReleaseVelocity: (vx, vy, lastMoveMs) => app._sampleReleaseVelocity(vx, vy, lastMoveMs),
      computeReleaseInertia: (vx, vy, lastMoveMs) => app._computeReleaseInertia(vx, vy, lastMoveMs),
      willLaunchPinball: (vx, vy) => app._willLaunchPinball(vx, vy),
      onDragFinished: (allowInertia, presetInertia, presetVel) =>
        app._onDragFinished(allowInertia, presetInertia, presetVel),
    });
  }

  private async _applyDesktopGeometry(
    s: PetSettings,
    revision: number,
    positionRevision: number,
    restoredPosition: { x: number; y: number } | null,
    opts: { force?: boolean } = {}
  ): Promise<void> {
    await applyDesktopGeometry(this._windowGeometryHost(), s, revision, positionRevision, restoredPosition, opts);
  }

  private _animationsAllowed(): boolean {
    return platform === 'tauri' && !!this._canvas?.parentElement && typeof window.matchMedia === 'function'
      && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  private _canAnimateScale(restoredPosition: { x: number; y: number } | null): boolean {
    return !restoredPosition && !this._chatView && this._metricsSynced && !!this._model?.isReady() && this._animationsAllowed();
  }

  /** 比例 ↔ 画内显示比例（CSS px / 模型单位），与 _baseWindowSize、_naturalScaleCss 同式。 */
  private _cssScaleFor(scale: number): number {
    return this._baseWindowSize().baseH * scale / PetApp._renderMarginRatio / this._model.boundsH;
  }

  private _scaleForCss(css: number): number {
    return css * PetApp._renderMarginRatio * this._model.boundsH / this._baseWindowSize().baseH;
  }

  /**
   * 比例 scale 的舞台在外窗内的矩形：尺寸 = 该比例的自然窗口，脚底与外窗脚底重合。
   * unit = 每 CSS px 的输出单位（CSS 传 1，物理像素传 scaleFactor）；超出容量时铺满外窗。
   */
  private _stageRect(scale: number, winW: number, winH: number, unit: number, mirror = this._settings.mirror):
    { left: number; top: number; width: number; height: number } {
    const { baseW, baseH } = this._baseWindowSize();
    const ready = this._model?.isReady();
    return computeStageRect({
      scale, baseW, baseH, winW, winH, unit,
      bounds: ready ? this._model.getStaticBounds() : null,
      boundsH: ready ? this._model.boundsH : 1,
      boundsAspect: ready ? this._model.boundsAspect : 0,
      renderMarginRatio: PetApp._renderMarginRatio,
      mirror,
    });
  }

  /** 当前显示比例（补间中取补间值）下的舞台矩形，CSS px；chat 入口与卡片宽以它为准。 */
  private _shownStageRectCss(): { left: number; top: number; width: number; height: number } {
    const scale = this._deskScale ? this._scaleForCss(this._deskScale.shown) : this._settings.scale;
    return this._stageRect(scale, window.innerWidth, window.innerHeight, 1);
  }

  /** 外窗能容纳的最大显示比例（CSS px / 模型单位）。 */
  private _deskCapacityCss(): number {
    return this._naturalScaleCss(window.innerWidth, window.innerHeight, false);
  }

  /**
   * Windows 缩放：外窗不动，舞台临时铺满外窗，渲染循环把显示比例逼近 target（_stepDesktopScale），
   * 以静态脚底为锚改模型矩阵，浮点精度、不取整，反向输入从当前显示比例继续。
   */
  private _setDesktopScaleTarget(scale: number): void {
    const now = performance.now();
    const target = Math.min(this._cssScaleFor(scale), this._deskCapacityCss());
    let d = this._deskScale;
    if (!d) {
      const shown = Math.min(this._cssScaleFor(this._deskRestScale || scale), this._deskCapacityCss());
      if (Math.abs(shown / target - 1) < 0.001) { this._persistDesktopPos(); return; }
      d = this._deskScale = { shown, target, last: now, input: now };
    }
    d.target = target; d.input = now;
  }

  /** 渲染循环内推进显示比例；到位且输入静置后舞台收回目标比例的自然矩形（同一帧重绘）。 */
  private _stepDesktopScale(now: number): void {
    const d = this._deskScale;
    if (!d) return;
    const dt = Math.min(64, Math.max(0, now - d.last));
    d.last = now;
    const before = d.shown;
    d.shown += (d.target - d.shown) * (1 - Math.exp(-dt / PetApp._scaleEaseMs));
    if (Math.abs(d.shown / d.target - 1) < 0.001) d.shown = d.target;
    // chat 外窗尺寸固定，逐帧只平移，跟随角色当前显示大小。
    if (d.shown !== before) this._syncChatAnchor();
    if (d.shown !== d.target || now - d.input < PetApp._deskScaleSettleMs) return;
    this._deskScale = null;
    this._persistDesktopPos();
    this._syncChatAnchor();
  }

  /** 舞台 CSS 矩形逐帧同步（变化才写）；补间期间铺满外窗，静止时只占当前比例的自然矩形。 */
  private _layoutStage(): void {
    if (platform !== 'tauri' || this._wrapWindow || !this._deskCapacityReady || !this._model?.isReady()) return;
    const stage = this._canvas.parentElement;
    if (!stage) return;
    const W = window.innerWidth, H = window.innerHeight;
    let r = { left: 0, top: 0, width: W, height: H };
    if (!this._deskScale) {
      this._deskRestScale = Math.min(this._settings.scale, H / this._baseWindowSize().baseH);
      r = this._stageRect(this._deskRestScale, W, H, 1);
    }
    // 对齐物理像素：画布缓冲与屏幕像素一一对应，不做亚像素重采样。
    const dpr = window.devicePixelRatio || 1;
    const px = (v: number) => `${Math.round(v * dpr) / dpr}px`;
    const key = [px(r.left), px(r.top), px(r.width), px(r.height)];
    const joined = key.join(' ');
    if (joined === this._stageKey) return;
    this._stageKey = joined;
    this._canvasRectDirty = true;
    Object.assign(stage.style, { inset: 'auto', left: key[0], top: key[1], width: key[2], height: key[3] });
  }

  /** 换显示器后外窗容量不符：隐藏页面再改原生几何，新尺寸画好后再显示（只在拖动结束时发生）。 */
  private _refreshDesktopCapacity(): void {
    refreshDesktopCapacity(this._windowGeometryHost());
  }

  /**
   * 原生尺寸交接：先隐藏页面内容再改几何，等视口换成新尺寸后再多等一帧显示，
   * 让 WebView2 那一两帧旧位图是空白而不是错位的角色。只用于启动与换显示器。
   */
  private async _withHiddenPage(operation: () => Promise<void>): Promise<void> {
    await withHiddenPage(this._tauriWindow, operation);
  }

  /** chat 卡片宽 = pet 窗口宽 × 1.18（逐帧上报，壳侧钳制并换算整卡缩放）。 */
  private _reportChatLayout(): void {
    if (platform !== 'tauri' || !this._metricsSynced || !this._model?.isReady()) return;
    // 按当前显示比例的舞台宽折算，缩放补间期间 chat 卡片跟角色同步变宽。
    const stageW = this._deskCapacityReady ? this._shownStageRectCss().width
      : this._canvas.parentElement?.getBoundingClientRect().width ?? 0;
    if (!(stageW > 0)) return;
    const width = Math.round(stageW * 1.18);
    if (width === this._chatLayoutWidth) return;
    this._chatLayoutWidth = width;
    void import('@tauri-apps/api/core').then(m => m.invoke('set_chat_layout', { width })).catch(() => {});
  }

  /** 所有应用侧原生几何写入共用队列；已开始的副作用不能用 revision 丢弃。 */
  private _queueWindowGeometry(operation: () => Promise<void>, label: string): Promise<void> {
    this._windowGeometryPending = (this._windowGeometryPending ?? 0) + 1;
    this._windowGeometryRevision = (this._windowGeometryRevision ?? 0) + 1;
    const task = (this._windowSettingsTask ?? Promise.resolve()).then(async () => {
      if (this._windowResizeRecovery) await this._windowResizeRecovery(false);
      await operation();
    }).catch(error => { this._windowGeometryError = error; console.warn(label, error); }).finally(() => { this._windowGeometryPending--; });
    this._windowSettingsTask = task;
    return task;
  }

  /** IPC 拒绝不能证明 Win32 副作用未发生；所有位置写入用读回确认统一处理。 */
  private async _setWindowPositionVerified(position: import('@tauri-apps/api/window').PhysicalPosition): Promise<void> {
    const win = this._tauriWindow;
    if (!win) throw new Error('Pet window unavailable');
    try { await win.setPosition(position); }
    catch (error) {
      const actual = await win.outerPosition();
      if (actual.x !== position.x || actual.y !== position.y) throw error;
      console.warn('Pet position IPC failed after native position was applied', error);
    }
    this._windowGeometryError = null;
  }

  /** 缩放/重置改变原点时，后到的拖动仍表示相同屏幕位移，不能退回旧原点。 */
  private _rebaseWindowPosition(target: { x: number; y: number }, before: { x: number; y: number }, revision: number): void {
    if (revision === (this._windowPositionRevision ?? 0)) {
      this._winPhysX = target.x; this._winPhysY = target.y;
    } else if (this._windowPositionKind === 'move') {
      this._winPhysX += target.x - before.x; this._winPhysY += target.y - before.y;
    }
  }

  /** 与 _render 相同的适配公式；输入、输出均为物理像素。 */
  private _windowFootOffset(
    size: { width: number; height: number }, mirror: boolean, chatOpen: boolean
  ): { x: number; y: number } {
    const ready = this._model?.isReady();
    return computeWindowFootOffset({
      width: size.width,
      height: size.height,
      bounds: ready ? this._model.getStaticBounds() : null,
      boundsH: ready ? this._model.boundsH : 1,
      boundsAspect: ready ? this._model.boundsAspect : 0,
      renderMarginRatio: PetApp._renderMarginRatio,
      mirror,
      chatOpen,
    });
  }

  /** 刷新壳侧屏幕尺寸缓存（CSS px；缩放和贴边共用）。 */
  private _refreshShellMetrics(): void {
    const shell = androidShell();
    if (!shell) return;
    try {
      const m = JSON.parse(shell.getMetrics()) as {
        screenW: number;
        screenH: number;
      };
      if (m.screenW > 0 && m.screenH > 0) {
        this._screenW = m.screenW;
        this._screenH = m.screenH;
      }
    } catch {
      // 保持缓存
    }
  }

  private _applyWindowSettingsAndroid(s: PetSettings, restoreWindow: boolean, displayChanged = false): void {
    applyWindowSettingsAndroid(this._windowGeometryHost(), s, restoreWindow, displayChanged);
  }

  /**
   * 贴合模式原点是否未设置。
   * App 内全屏模式的拖动结束曾把 (0,0) 当窗口坐标写入 posX/posY，
   * 而合法原点（角色锚点）不可能是 (0,0)——视为未设置，走默认位。
   */
  private _originUnset(): boolean {
    const { posX, posY } = this._settings;
    return posX == null || posY == null || (posX === 0 && posY === 0);
  }

  /** 镜像显示：画布 CSS 翻转（合成层零成本）+ 命中区域/视线同步翻转。 */
  public setMirrored(v: boolean): void {
    this._canvas.style.transform = v ? 'scaleX(-1)' : '';
  }

  /** 设置窗口/托盘事件接线；模型重载时复用注册任务，避免重复监听。 */
  private _wireSettingsSync(): Promise<void> {
    return wireSettingsSync(this._shellBridgeHost());
  }

  /** 向设置窗口广播当前设置（托盘改动后保持 UI 同步）。 */
  private _broadcastSettings(): void {
    const win = this._tauriWindow;
    if (!win) return;
    import('@tauri-apps/api/event')
      .then((ev) => {
        ev.emitTo('settings', 'settings-changed', this._settings).catch(() => {});
      })
      .catch(() => {});
  }

  /** 合成层透明度不改变 WebGL 原始 alpha，命中采样及阈值保持原样。 */
  private _applyPetDisplay(s: PetSettings): void {
    applyPetDisplay(this._shellBridgeHost(), s);
  }

  /**
   * 壳动作入口（tray-action 形状）：Windows 托盘/设置窗口经 Tauri 事件，
   * Android 设置页经壳桥 notifyPetAction 转发（main.ts 暴露给
   * window.__pet.onShellAction）。
   */
  public onShellAction(p: ShellAction): void {
    dispatchShellAction(this._shellBridgeHost(), p);
  }

  /** 模型、台词和气泡就绪后补发；忙碌/暂停等仲裁仍由正常入口处理。 */
  private _flushPendingShellActions(): void {
    this._shellActionsReady = true;
    const pending = this._pendingShellActions.splice(0);
    for (const action of pending) this.onShellAction(action);
  }

  /** 上次保存的手动状态；null = 自动（无存档或存档损坏）。 */
  private static _savedManualState(): string | null {
    try {
      const saved = JSON.parse(window.localStorage.getItem('aliya_pet_state') ?? 'null') as { manual?: unknown } | null;
      return typeof saved?.manual === 'string' && saved.manual ? saved.manual : null;
    } catch {
      return null;
    }
  }

  /** 向设置窗口广播当前状态（「表情与状态」面板高亮同步）。 */
  private _broadcastState(name: string, manual: string | null): void {
    const payload = { state: name, manual };
    // 存档：下次启动与安卓悬浮窗据此恢复手动状态；安卓设置页（另一 WebView）也经它读取高亮。
    try { window.localStorage.setItem('aliya_pet_state', JSON.stringify(payload)); } catch { /* 存储不可用则跳过 */ }
    if (!this._tauriWindow) return;
    import('@tauri-apps/api/event')
      .then((ev) => {
        ev.emitTo('settings', 'pet-state', payload).catch(() => {});
      })
      .catch(() => {});
  }

  /** 统一动作入口：程序微动走互动覆盖通道，Live2D 动作走模型。 */
  private _playAction(name: string, opts?: { areaId?: string; side?: number }): boolean {
    if (isProceduralReactionType(name)) {
      if (!this._interaction || !this._model?.isReady() || this._interaction.petting.isPettingSessionActive) return false;
      this._interaction.procedural.apply(proceduralReaction(name, opts));
      return true;
    }
    return this._playMotion(name);
  }

  private _playMotion(name: string): boolean {
    if (!isMotion(name)) return false;
    const ok = this._model?.playAction(name) ?? false;
    if (ok) this._behavior?.notifyManualAction();
    return ok;
  }

  /**
   * 互动反应的临时表情：随台词持续（台词时长按气泡节奏估算），没有台词时保持 3 秒，
   * 之后回到当前状态默认表情。只有聊天表演实际套用（applied）时才不覆盖它；
   * busy 让位期间允许展示互动表情。
   */
  private _expressForReaction(name: string, line: ResolvedDialogue | null): void {
    this._chatPerformance?.tick?.();
    if (this._chatPerformance?.applied) return;
    if (!this._model?.startExpression(name)) return;
    this._ai?.cancelExpressionTimer?.();
    this._ai?.emitExpression?.(name);
    if (this._reactionExpressionTimer) clearTimeout(this._reactionExpressionTimer);
    const ms = line ? line.pages.reduce((sum, p) => sum + 600 + p.text.length * 90, line.pages.length > 0 ? 1200 : 900) : 3000;
    this._reactionExpressionTimer = setTimeout(() => {
      this._reactionExpressionTimer = null;
      // 只有聊天表演已接管脸部时才让位；表演待命（busy 未套用）时不复位，
      // 表演取消也不会清理，互动表情会一直卡住。
      if (this._chatPerformance?.applied) return;
      if (this._model?.getCurrentExpression() === name) {
        const back = this._stateEngine?.definition.expression ?? null;
        this._model.startExpression(back);
        this._ai?.emitExpression?.(back);
      }
    }, ms);
  }

  private _clearReactionExpression(): void {
    if (!this._reactionExpressionTimer) return;
    clearTimeout(this._reactionExpressionTimer);
    this._reactionExpressionTimer = null;
    if (!this._chatPerformance?.applied && this._model?.isReady?.()) {
      const back = this._stateEngine?.definition.expression ?? null;
      this._model.startExpression(back);
      this._ai?.emitExpression?.(back);
    }
  }

  /** 位置重置：移回主屏幕中央。 */
  public resetPosition(): void {
    resetPetPosition(this._windowGeometryHost());
  }

  /** 短暂显示贴边成功反馈，不额外扩大可点击区域。 */
  private _showSnapHint(edges: string[]): void {
    if (!edges.length) return;
    document.body.dataset.snapEdge = edges.join(' ');
    document.body.classList.remove('snap-confirm');
    void document.body.offsetWidth;
    document.body.classList.add('snap-confirm');
    if (this._snapHintTimer) clearTimeout(this._snapHintTimer);
    this._snapHintTimer = setTimeout(() => {
      document.body.classList.remove('snap-confirm');
      delete document.body.dataset.snapEdge;
      this._snapHintTimer = null;
    }, 650);
  }

  private static _snapAxis(
    pos: number, min: number, max: number, zone: number,
  ): { v: number; edge: 'min' | 'max' | null } {
    return snapAxis(pos, min, max, zone);
  }

  private _isReduceMotion(): boolean {
    return typeof window !== 'undefined'
      && (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false);
  }

  private _setPinballMode(enabled: boolean): void {
    const next = Boolean(enabled);
    const changed = this._settings.pinballMode !== next;
    this._settings = { ...this._settings, pinballMode: next };
    saveSettings(this._settings);
    this._broadcastSettings();
    if (platform === 'tauri') {
      void import('@tauri-apps/api/core')
        .then(m => m.invoke('sync_pinball_menu', { checked: next }))
        .catch(() => {});
    }
    if (!next && this._pinball?.bouncing) {
      this._pinball.stopBouncing();
      this._stopAndroidPinballSync();
      this._rectDirty = true;
    } else if (changed && !this._dragging && !this._nativeDragging && !this._isReduceMotion()) {
      // 模式切换给予轻量动作提示，不改变人物大小与旋转。
      if (this._model?.isReady() && !this._interaction?.petting.isPettingSessionActive && !this._chatPerformance?.applied) {
        this._expressForReaction(next ? 'surprised' : 'happy', null);
      }
    }
  }

  private _sampleReleaseVelocity(
    vxCss: number,
    vyCss: number,
    lastMoveMs: number,
    now = performance.now(),
  ): { vx: number; vy: number; speed: number } {
    return computeReleaseVelocity(
      vxCss, vyCss, lastMoveMs, now, this._isReduceMotion(),
      PetApp._inertiaStaleLimitMs, PetApp._inertiaStaleTauMs,
    );
  }

  private _computeReleaseInertia(
    vxCss: number,
    vyCss: number,
    lastMoveMs: number,
    now = performance.now(),
  ): { dxCss: number; dyCss: number; durMs: number } {
    const vel = this._sampleReleaseVelocity(vxCss, vyCss, lastMoveMs, now);
    return computeReleaseInertia(vel, PetApp._inertiaMinSpeedPxPerSec, PetApp._inertiaMaxDistCss, PetApp._inertiaTimeSec);
  }

  private _willLaunchPinball(vxCss: number, vyCss: number): boolean {
    return !!(this._settings?.pinballMode && !this._isReduceMotion() && this._pinball?.canLaunch(vxCss, vyCss));
  }

  /** 松手后执行弹球发射或惯性滑行与贴边；Windows 由系统选择所在显示器，完全出屏时选择最近显示器。 */
  private _onDragFinished(
    allowInertia = false,
    presetInertia?: { dxCss: number; dyCss: number; durMs: number },
    presetVel?: { vx: number; vy: number },
  ): void {
    onDragFinished(this._windowGeometryHost(), allowInertia, presetInertia, presetVel);
  }

  /** 持久化桌面舞台左上角（物理 px）；固定容量外窗下与旧版"窗口左上角"同口径。 */
  private _persistDesktopPos(size?: { width: number; height: number }): void {
    if (this._dragging || this._windowResizeRecovery || this._windowGeometryError) return;
    const r = this._physStageRect(size);
    this._settings.posX = Math.round(this._winPhysX) + Math.round(r.left);
    this._settings.posY = Math.round(this._winPhysY) + Math.round(r.top);
    saveSettings(this._settings);
  }

  /** 当前比例的舞台在外窗内的物理矩形；容量未定时为整个外窗。 */
  private _physStageRect(size?: { width: number; height: number }): { left: number; top: number; width: number; height: number } {
    const W = size?.width ?? Math.round(window.innerWidth * this._scaleFactor);
    const H = size?.height ?? Math.round(window.innerHeight * this._scaleFactor);
    if (!this._deskCapacityReady || !this._model?.isReady()) return { left: 0, top: 0, width: W, height: H };
    return this._stageRect(this._settings.scale, W, H, this._scaleFactor);
  }

  /** 桌面弹球碰撞边界：扣除舞台四周透明渲染余量，让角色脚底与轮廓贴齐工作区四壁。 */
  private _physPinballContentRect(size: { width: number; height: number }): { left: number; top: number; width: number; height: number } {
    return computePhysPinballContentRect({
      stageRect: this._physStageRect(size),
      bounds: this._model?.isReady() ? (this._model.getStaticBounds?.() ?? null) : null,
      boundsH: this._model?.boundsH ?? 0,
      boundsAspect: this._model?.boundsAspect ?? 0,
      renderMarginRatio: PetApp._renderMarginRatio,
      chatOpen: Boolean(this._chatView?.isOpen),
      mirror: !!this._settings?.mirror,
    });
  }

  /** 入口按钮：聊天打开或设置关闭时隐藏（hidden 同时让命中区与穿透放行区一并撤掉）。 */
  private _syncChatLauncherVisible(): void {
    if (!this._chatLauncher) return;
    const nextHidden = this._remoteChat.open || !this._settings.showChatButton;
    if (this._chatLauncher.hidden !== nextHidden) {
      this._chatLauncher.hidden = nextHidden;
      this._launcherRectDirty = true;
    }
  }

  private _pinballHost(): PinballRuntimeHost {
    if (this._pinballHostCache) return this._pinballHostCache;
    const app = this;
    return (this._pinballHostCache = {
      get pinball() { return app._pinball; },
      get wrapWindow() { return app._wrapWindow; },
      get nativeDragging() { return app._nativeDragging; },
      get dragging() { return app._dragging; },
      get rectInited() { return app._rectInited; },
      get appliedRectX() { return app._appliedRectX; },
      get appliedRectY() { return app._appliedRectY; },
      get appliedRectW() { return app._appliedRectW; },
      get appliedRectH() { return app._appliedRectH; },
      get scaleFactor() { return app._scaleFactor; },
      get settingsScale() { return app._settings?.scale ?? 1; },
      get hasDeskScale() { return Boolean(app._deskScale); },
      get hasScaleTween() { return Boolean(app._scaleTween); },
      get modelReady() { return Boolean(app._model?.isReady?.()); },
      get winPhysX() { return app._winPhysX; },
      set winPhysX(v) { app._winPhysX = v; },
      get winPhysY() { return app._winPhysY; },
      set winPhysY(v) { app._winPhysY = v; },
      get originCssX() { return app._originCssX; },
      set originCssX(v) { app._originCssX = v; },
      get originCssY() { return app._originCssY; },
      set originCssY(v) { app._originCssY = v; },
      get rectDirty() { return app._rectDirty; },
      set rectDirty(v) { app._rectDirty = v; },
      get boostUntil() { return app._boostUntil; },
      set boostUntil(v) { app._boostUntil = v; },
      get pinballScaleFactor() { return app._pinballScaleFactor; },
      set pinballScaleFactor(v) { app._pinballScaleFactor = v; },
      get pinballSyncing() { return app._pinballSyncing; },
      set pinballSyncing(v) { app._pinballSyncing = v; },
      get pinballNeedsSync() { return app._pinballNeedsSync; },
      set pinballNeedsSync(v) { app._pinballNeedsSync = v; },
      get pinballSubmittedX() { return app._pinballSubmittedX; },
      set pinballSubmittedX(v) { app._pinballSubmittedX = v; },
      get pinballSubmittedY() { return app._pinballSubmittedY; },
      set pinballSubmittedY(v) { app._pinballSubmittedY = v; },
      get pinballSimMs() { return app._pinballSimMs; },
      set pinballSimMs(v) { app._pinballSimMs = v; },
      get pinballLastBounceFeedbackMs() { return app._pinballLastBounceFeedbackMs; },
      set pinballLastBounceFeedbackMs(v) { app._pinballLastBounceFeedbackMs = v; },
      get androidPinballActive() { return app._androidPinballActive; },
      set androidPinballActive(v) { app._androidPinballActive = v; },
      get pinballBoundsCss() { return app._pinballBoundsCss; },
      set pinballBoundsCss(v) { app._pinballBoundsCss = v; },
      get lastPinballCatch() { return app._lastPinballCatch; },
      set lastPinballCatch(v) { app._lastPinballCatch = v; },
      getAndroidShell: () => androidShell(),
      getFixedWindowRect: () => app._fixedWindowRect(),
      isReduceMotion: () => app._isReduceMotion(),
      getStaticBounds: () => app._model?.getStaticBounds?.() ?? null,
      getShownSizeFactor: () => app._shownSizeFactor(),
      getCurrentScaleRange: () => app._currentScaleRange(),
      scaleToPercent: (s, minS, maxS) => (typeof scaleToPercent === 'function' ? scaleToPercent(s, minS, maxS) : s * 100),
      computeCatchScore: (speed, sizeScale, bounceCount, displayPercent) =>
        computePinballCatchScore(speed, sizeScale, bounceCount, displayPercent),
      showCatchHud: (result) => app._showPinballCatchHud(result),
      activity: () => app._coordination.activity(),
      triggerPartImpulse: (part, strength) => { app._model?.triggerPartImpulse?.(part, strength); },
      expressForReaction: (name) => app._expressForReaction(name, null),
      submitWindowPos: () => app._submitWindowPos(),
      persistDesktopPos: () => app._persistDesktopPos(),
      syncChatAnchor: () => app._syncChatAnchor(),
      refreshDesktopCapacity: () => app._refreshDesktopCapacity(),
      persistWrapOrigin: (x, y) => app._persistWrapOrigin(x, y),
      syncWrapWindow: () => app._syncWrapWindow(),
      kickImmediateFrame: () => app._kickImmediateFrame(),
    });
  }

  private _stopAndroidPinballSync(): void {
    stopAndroidPinballSync(this._pinballHost());
  }

  private _cancelPinball(): void {
    cancelPinball(this._pinballHost());
  }

  private _capturePinballCatch(): PinballCatchScore | null {
    return capturePinballCatch(this._pinballHost());
  }

  private _pinballHudHost(): PinballHudHost {
    if (this._pinballHudHostCache) return this._pinballHudHostCache;
    const app = this;
    return (this._pinballHudHostCache = {
      isAndroidWrap: () => app._wrapWindow && platform === 'android',
      sendNativeHud: (json: string) => {
        const shell = app._wrapWindow && platform === 'android' ? androidShell() : null;
        if (!shell?.setPinballCatchHud) return false;
        shell.setPinballCatchHud(json);
        return true;
      },
      playBubbleFallback: (text: string) => {
        if (!app._androidBubble) return false;
        void app._bubble?.play({
          entryId: 'pinball.catch',
          finalText: text,
          pages: [{ index: 0, text }],
        });
        return true;
      },
      getCanvasRect: () => app._canvas?.getBoundingClientRect?.() ?? null,
      getFallbackRectSize: () => ({ w: app._appliedRectW, h: app._appliedRectH }),
      getDynamicBounds: () => (app._model?.isReady?.() ? (app._model.getDynamicBounds?.() ?? null) : null),
      getStaticBounds: () => (app._model?.isReady?.() ? (app._model.getStaticBounds?.() ?? null) : null),
      getViewportTransform: () => app._modelViewportTransform(),
      getDpr: () => app._dpr || 1,
    });
  }

  private _hidePinballCatchHud(immediate = false): void {
    this._pinballHud?.hide(this._pinballHudHost(), immediate);
  }

  private _showPinballCatchHud(result: PinballCatchScore): void {
    this._pinballHud ??= new PinballCatchHud();
    this._pinballHud.show(this._pinballHudHost(), result);
  }

  private _startPinballDesktop(
    xCss: number,
    yCss: number,
    vxCss: number,
    vyCss: number,
    sf: number,
    bounds: PinballBounds,
  ): void {
    startPinballDesktop(this._pinballHost(), xCss, yCss, vxCss, vyCss, sf, bounds);
  }

  private _stepPinball(dt: number): void {
    stepPinball(this._pinballHost(), dt);
  }

  private _cancelSnapAnimation(): void {
    this._snapAnimToken++;
    this._cancelPinball();
    if (this._nativeSnapping) {
      // 原点已是终点：下一帧把窗口矩形下发到终点（壳收到 setWindowRect 即停掉原生动画）。
      this._nativeSnapping = false;
      this._rectInited = false;
    }
    this._snapAnimation?.cancel();
    this._snapAnimation = null;
    if (this._snapHintTimer) clearTimeout(this._snapHintTimer);
    this._snapHintTimer = null;
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.remove('snap-confirm');
      delete document.body.dataset.snapEdge;
    }
  }

  /**
   * Android 拖动结束：惯性滑行 + 贴边吸附（缓动归位）+ 位置持久化。
   */
  private _onDragFinishedAndroid(
    forceNearestEdge = false,
    inertia?: { dxCss: number; dyCss: number; durMs: number },
    pinballVel?: { vx: number; vy: number },
  ): void {
    onDragFinishedAndroid(this._windowGeometryHost(), forceNearestEdge, inertia, pinballVel);
  }

  /** 持久化悬浮窗原点（localStorage + 壳侧 SharedPreferences 双写）。 */
  private _persistWrapOrigin(x = this._originCssX, y = this._originCssY): void {
    const shell = androidShell();
    this._settings.posX = x;
    this._settings.posY = y;
    saveSettings(this._settings);
    shell?.setPref('petX', String(Math.round(x)));
    shell?.setPref('petY', String(Math.round(y)));
  }

  // ---------- 台词 ----------

  /**
   * 聊天占用台词位：Windows 独立聊天窗打开，或内嵌聊天正显示回复/连接/记录面板。
   * 安卓主界面聊天常开但平时只有输入框，此时桌宠照常说台词（与悬浮窗一致）。
   */
  private _chatHoldsSpeech(): boolean {
    return this._remoteChat.open || (this._chatView?.panelVisible ?? false);
  }

  private _canForceReactionSpeech(): boolean {
    return this._paused !== true && this._running !== false && !this._chatHoldsSpeech() &&
      !this._chat?.busy && !this._chatView?.typing && !this._chatView?.replying &&
      !this._remoteChat?.busy && !this._remoteChat?.typing && !this._remoteChat?.replying;
  }

  private _speak(resolved: ResolvedDialogue, source: SpeechSource, urgent = false): void {
    if (this._chatHoldsSpeech() && source !== 'conversation') return;
    if (urgent ? this._canForceReactionSpeech() : this._coordination.canSpeak(source)) {
      void this._bubble?.play(resolved);
    }
  }

  /**
   * 随机台词：从通用反应组与当前时段反应组里抽一组，按两边台词数量分配概率。
   * 与互动反应一样，台词、表情、动作同时出现。
   */
  private _playRandom(source: 'ambient' | 'manual' = 'ambient'): void {
    if (this._chatHoldsSpeech() || !this._coordination.canSpeak(source)) return;
    const time = `time.${timeScene(new Date())}`;
    const general = this._reactions.lineCount('random'), timed = this._reactions.lineCount(time);
    if (general + timed === 0) return;
    this._playReaction(Math.random() * (general + timed) < timed ? time : 'random', source);
  }

  /** 播放一个非触碰触发的反应组（随机台词、问候）：动作走统一入口，表情随台词。 */
  private _playReaction(trigger: string, source: SpeechSource): void {
    const pick = this._reactions.pick(trigger);
    if (!pick) return;
    if (pick.group.action) this._playAction(pick.group.action);
    if (pick.group.expression) this._expressForReaction(pick.group.expression, pick.line);
    if (pick.line) this._speak(pick.line, source);
  }

  // ---------- 指针输入 ----------

  private _pointerHost(): PointerHost {
    if (this._pointerHostCache) return this._pointerHostCache;
    const app = this;
    return (this._pointerHostCache = {
      get platform() { return platform; },
      get isEmbed() { return isEmbed; },
      get wrapWindow() { return app._wrapWindow; },
      get canvas() { return app._canvas; },
      get modelReady() { return Boolean(app._model?.isReady?.()); },
      get modelBoundsW() { return app._model?.boundsW ?? 1; },
      get modelBoundsH() { return app._model?.boundsH ?? 1; },
      get modelBoundsAspect() { return app._model?.boundsAspect ?? 0.64; },
      get fullClickThrough() { return app._fullClickThrough; },
      get chatViewOpen() { return Boolean(app._chatView?.isOpen); },
      get settings() { return app._settings; },
      get hitAreas() { return app._hitAreas; },
      get interaction() { return app._interaction; },
      get behavior() { return app._behavior; },
      get lift() { return app._lift; },
      get bubble() { return app._bubble; },
      get hitMaskHasData() { return Boolean(app._hitMaskData?.length); },
      get windowMarginRatio() { return PetApp._windowMarginRatio; },
      get dragThresholdPx() { return PetApp._dragThresholdPx; },
      get touchTapTolerancePx() { return PetApp._touchTapTolerancePx; },
      get interactiveCursorAreas() { return PetApp._interactiveCursorAreas; },
      get activePointerId() { return app._activePointerId; },
      set activePointerId(v) { app._activePointerId = v; },
      get leftDown() { return app._leftDown; },
      set leftDown(v) { app._leftDown = v; },
      get dragCandidate() { return app._dragCandidate; },
      set dragCandidate(v) { app._dragCandidate = v; },
      get dragging() { return app._dragging; },
      set dragging(v) { app._dragging = v; },
      get nativeDragging() { return app._nativeDragging; },
      set nativeDragging(v) { app._nativeDragging = v; },
      get touchPetting() { return app._touchPetting; },
      set touchPetting(v) { app._touchPetting = v; },
      get touchTapCandidate() { return app._touchTapCandidate; },
      set touchTapCandidate(v) { app._touchTapCandidate = v; },
      get touchClickCandidateActive() { return app._touchClickCandidateActive; },
      set touchClickCandidateActive(v) { app._touchClickCandidateActive = v; },
      get touchClickCandidate() { return app._touchClickCandidate; },
      set touchClickCandidate(v) { app._touchClickCandidate = v; },
      get pinballCaughtPointerId() { return app._pinballCaughtPointerId; },
      set pinballCaughtPointerId(v) { app._pinballCaughtPointerId = v; },
      get downScreenX() { return app._downScreenX; },
      set downScreenX(v) { app._downScreenX = v; },
      get downScreenY() { return app._downScreenY; },
      set downScreenY(v) { app._downScreenY = v; },
      get downClientX() { return app._downClientX; },
      set downClientX(v) { app._downClientX = v; },
      get downClientY() { return app._downClientY; },
      set downClientY(v) { app._downClientY = v; },
      get lastScreenX() { return app._lastScreenX; },
      set lastScreenX(v) { app._lastScreenX = v; },
      get lastScreenY() { return app._lastScreenY; },
      set lastScreenY(v) { app._lastScreenY = v; },
      get lastMoveEventMs() { return app._lastMoveEventMs; },
      set lastMoveEventMs(v) { app._lastMoveEventMs = v; },
      get dragVelX() { return app._dragVelX; },
      set dragVelX(v) { app._dragVelX = v; },
      get dragVelY() { return app._dragVelY; },
      set dragVelY(v) { app._dragVelY = v; },
      get dragLastMoveMs() { return app._dragLastMoveMs; },
      set dragLastMoveMs(v) { app._dragLastMoveMs = v; },
      get hoverCursor() { return app._hoverCursor; },
      set hoverCursor(v) { app._hoverCursor = v; },
      get liftPivot() { return app._liftPivot; },
      set liftPivot(v) { app._liftPivot = v; },
      get contentScaleCss() { return app._contentScaleCss; },
      get originCssX() { return app._originCssX; },
      get originCssY() { return app._originCssY; },
      get appliedRectX() { return app._appliedRectX; },
      get appliedRectY() { return app._appliedRectY; },
      getAndroidShell: () => androidShell(),
      hotkeyFromEvent: (e) => hotkeyFromEvent(e),
      getViewportTransform: () => app._modelViewportTransform(),
      activity: () => app._coordination.activity(),
      isOnCharacter: (e) => app._isOnCharacter(e),
      maskOpaqueAt: (e) => app._maskOpaqueAt(e),
      capturePinballCatch: () => app._capturePinballCatch(),
      cancelSnapAnimation: () => app._cancelSnapAnimation(),
      publishHitMask: () => app._publishHitMask(),
      syncWindowMetrics: () => app._syncWindowMetrics(),
      modelPointAt: (x, y) => app._modelPointAt(x, y),
      moveWindowBy: (dx, dy) => app._moveWindowBy(dx, dy),
      sampleReleaseVelocity: (vx, vy, lastMoveMs) => app._sampleReleaseVelocity(vx, vy, lastMoveMs),
      willLaunchPinball: (vx, vy) => app._willLaunchPinball(vx, vy),
      onDragFinished: (allowInertia, presetInertia, presetVel) =>
        app._onDragFinished(allowInertia, presetInertia, presetVel),
      resetDragState: () => app._resetDragState(),
      cancelInteraction: () => app._cancelInteraction(),
      setPinballMode: (enabled) => app._setPinballMode(enabled),
    });
  }

  private _wrapToRefNorm(xCss: number, yCss: number): { nx: number; ny: number } {
    return wrapToRefNorm(this._pointerHost(), xCss, yCss);
  }

  private _eventNorm(e: PointerEvent): { nx: number; ny: number } {
    return eventNorm(this._pointerHost(), e);
  }

  private _hitEventNorm(e: PointerEvent): { nx: number; ny: number } {
    return hitEventNorm(this._pointerHost(), e);
  }

  private _updatePointerLook(e: PointerEvent): void {
    updatePointerLook(this._pointerHost(), e);
  }

  private _ctx(e: PointerEvent, isSecondary: boolean): PointerContext {
    return buildPointerContext(this._pointerHost(), e, isSecondary);
  }

  private _wirePointerEvents(): void {
    wirePointerEvents(this._pointerHost());
  }

  private _resetDragState(): void {
    this._leftDown = false;
    this._dragCandidate = false;
    this._touchClickCandidateActive = false;
    this._touchClickCandidate = false;
    this._pinballCaughtPointerId = null;
    this._dragVelX = 0;
    this._dragVelY = 0;
    this._dragLastMoveMs = 0;
    this._hoverCursor = '';
    this._interaction?.dragReaction.cancel();
    if (this._dragging && this._behavior) this._behavior.isDragging = false;
    if (this._dragging && this._canvas?.style) this._canvas.style.cursor = '';
    this._dragging = false;
  }

  /**
   * 结束所有未完成互动：手势被壳层抢成拖动 / pointercancel / 窗口失焦时，
   * 配对的 pointerup 可能永远不到达，需主动收尾，否则按下状态与 expand=96 卡死。
   */
  private _cancelInteraction(): void {
    const pointerId = this._activePointerId;
    this._activePointerId = null;
    if (pointerId != null && this._canvas?.hasPointerCapture(pointerId)) {
      this._canvas.releasePointerCapture(pointerId);
    }
    this._touchPetting = false;
    this._touchTapCandidate = false;
    this._pinballCaughtPointerId = null;
    this._hoverCursor = '';
    if (!this._dragging && this._canvas?.style) this._canvas.style.cursor = '';
    this._interaction?.cancel();
    this._clearReactionExpression?.();
    this._coordination.activity();
    this._publishHitMask();
  }

  /** 拉取窗口物理位置与 DPI 缩放；旧查询不得覆盖正在提交或播放动画的位置。 */
  private _syncWindowMetrics(): void {
    const win = this._tauriWindow;
    if (!win) return;
    if (this._windowGeometryPending > 0 || this._windowResizeRecovery) return;
    const token = this._snapAnimToken;
    const geometryRevision = this._windowGeometryRevision;
    Promise.all([win.outerPosition(), win.scaleFactor()])
      .then(([pos, sf]) => {
        if (geometryRevision !== this._windowGeometryRevision || this._windowGeometryPending > 0) return;
        this._scaleFactor = sf;
        this._metricsSynced = true;
        if (token === this._snapAnimToken && !this._dragging && !this._windowMoveTask &&
            !this._snapAnimation && !this._pinball?.active) {
          this._winPhysX = pos.x;
          this._winPhysY = pos.y;
          this._syncChatAnchor();
        }
      })
      .catch(error => console.warn('Failed to read pet window metrics', error));
  }

  /**
   * 向壳上报模型可见矩形（客户区比例）：底边 = 脚底，横向沿用画布宽
   * （chat 宽 = 锚宽 × 1.18 的既有观感不变）。锚点不能取含渲染余量的
   * 整个画布——余量随窗口线性放大，用画布当锚点，缩放越大 chat 离脚越远。
   * known 传入缩放落定时的实际客户区尺寸（applySettings 路径）；缺省按画布实测。
   * 协议发送相对于客户区的比例矩形，完全不混入屏幕位置或另一次 DPI 采样。
   */
  private _syncChatAnchor(known?: { cssW: number; cssH: number }): void {
    if (platform !== 'tauri' || !this._metricsSynced) return;
    // IPC 不携带屏幕原点；局部比例由 Rust 同一原生矩形快照还原，移动/DPI 不混时刻。
    const viewportW = known?.cssW ?? window.innerWidth;
    const viewportH = known?.cssH ?? window.innerHeight;
    if (!(viewportW > 0 && viewportH > 0)) return;
    // 固定容量外窗：锚点取当前比例的舞台，不取整个透明外窗。
    const rect = this._deskCapacityReady && this._model?.isReady()
      ? (known ? this._stageRect(this._settings.scale, viewportW, viewportH, 1) : this._shownStageRectCss())
      : known ? { left: 0, top: 0, width: known.cssW, height: known.cssH } : this._canvas.getBoundingClientRect();
    const norm = computeChatAnchorNorm({
      rect,
      viewportW,
      viewportH,
      bounds: this._model?.isReady() ? this._model.getStaticBounds() : null,
      boundsH: this._model?.boundsH ?? 1,
      renderMarginRatio: PetApp._renderMarginRatio,
    });
    const revision = this._chatAnchorRevision = Math.max((this._chatAnchorRevision ?? 0) + 1,
      Math.round((performance.timeOrigin + performance.now()) * 1000));
    const payload = { ...norm, revision };
    void import('@tauri-apps/api/core')
      .then(m => m.invoke('sync_chat_anchor', payload))
      .catch(error => console.warn('Failed to synchronize local chat anchor', error));
  }

  /** 拖动只跟随指针，不在移动过程中吸附或限制位置。 */
  private _moveWindowBy(deltaCssX: number, deltaCssY: number): void {
    if (platform === 'android') {
      // 壳侧同步应用增量（乘 density），无缓存竞态问题
      androidShell()?.moveWindowBy(deltaCssX, deltaCssY);
      return;
    }
    const win = this._tauriWindow;
    if (!win || !this._metricsSynced) return;
    this._winPhysX += deltaCssX * this._scaleFactor;
    this._winPhysY += deltaCssY * this._scaleFactor;
    void this._submitWindowPos().catch(() => this._syncWindowMetrics());
  }

  /** 串行提交窗口位置；拖动合并目标，动画等待实际提交后再采样下一帧。 */
  private _submitWindowPos(): Promise<void> {
    const win = this._tauriWindow;
    if (!win) return Promise.resolve();
    const revision = this._windowPositionRevision = (this._windowPositionRevision ?? 0) + 1;
    this._windowPositionKind = 'move';
    const task = this._queueWindowGeometry(async () => {
      const m = this._tauriWindowMod ??= await import('@tauri-apps/api/window');
      if (revision !== this._windowPositionRevision) return;
      const x = Math.round(this._winPhysX), y = Math.round(this._winPhysY);
      await this._setWindowPositionVerified(new m.PhysicalPosition(x, y));
      this._windowResizeRemainder = { x: 0, y: 0 };
    }, 'Failed to move pet window').finally(() => {
      if (this._windowMoveTask === task) this._windowMoveTask = null;
    });
    this._windowMoveTask = task;
    return task;
  }

  // ---------- 渲染循环 ----------

  public getCanvas(): HTMLCanvasElement {
    return this._canvas;
  }

  /** 调试句柄（CDP 验证用）。 */
  public get interaction(): InteractionService | null {
    return this._interaction;
  }
  public get reactions(): ReactionLibrary {
    return this._reactions;
  }
  public get model(): PetModel | null {
    return this._model;
  }

  private _readCanvasRect(forceFresh = false): { left: number; top: number; width: number; height: number } {
    if (!forceFresh && this._canvasResizeObserver && !this._canvasRectDirty && this._cachedCanvasRect) {
      return this._cachedCanvasRect;
    }
    const r = this._canvas.getBoundingClientRect();
    if (this._canvasResizeObserver) {
      this._cachedCanvasRect = { left: r.left, top: r.top, width: r.width, height: r.height };
      this._canvasRectDirty = false;
      return this._cachedCanvasRect;
    }
    return r;
  }

  private _resizeCanvas(rect = this._readCanvasRect()): void {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this._dpr = dpr;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (this._canvas.width !== w || this._canvas.height !== h) {
      this._canvas.width = w;
      this._canvas.height = h;
    }
  }

  private _startLoop(): void {
    if (this._running) return;
    this._running = true;
    this._lastFrameTime = performance.now();
    this._scheduleFrame();
    // 后台/熄屏时停止渲染循环（Android 壳与浏览器通用）
    if (isEmbed && typeof IntersectionObserver !== 'undefined') {
      new IntersectionObserver((entries) => {
        this._embedOffscreen = !entries.some(e => e.isIntersecting);
        this.setPaused(document.hidden || this._embedOffscreen);
      }).observe(this._canvas);
    }
    document.addEventListener('visibilitychange', () => {
      this.setPaused(document.hidden || this._embedOffscreen);
      // 后台期间 GL 上下文被回收过 → 回前台整页重建（否则画面永久冻结）
      if (!document.hidden) this._reloadAfterContextLoss();
    });
  }

  /**
   * GL 上下文丢失后的整页重建。防重载死循环：
   * 2 分钟内连续重建超 3 次放弃（驱动异常时保持现状，不劣化）。
   */
  private _reloadAfterContextLoss(): void {
    if (!this._glContextLost) return;
    try {
      const now = Date.now();
      const rec = JSON.parse(
        sessionStorage.getItem('glRecovery') ?? '{"n":0,"t":0}'
      ) as { n: number; t: number };
      const n = now - rec.t > 120000 ? 1 : rec.n + 1;
      sessionStorage.setItem('glRecovery', JSON.stringify({ n, t: now }));
      if (n > 3) return;
    } catch {
      // 存储不可用：照常重建
    }
    location.reload();
  }

  /** 背景场景动画：省电模式、后台、被辅助页盖住时冻结（与角色渲染循环同步停启）。 */
  private _syncBackgroundMotion(): void {
    this._chatBackground?.setStill(this._paused || this._covered || !!this._settings?.batterySaver);
  }

  /** 暂停/恢复渲染循环（屏幕熄灭、切后台）。 */
  public setPaused(paused: boolean): void {
    if (this._paused === paused) return;
    this._paused = paused;
    if (paused) this._behavior?.stop();
    else this._behavior?.start();
    this._syncBackgroundMotion();
    if (paused) {
      this._cancelScheduledFrame();
      this._chat?.stop();
      if (this._pinball?.active) {
        if (this._wrapWindow) this._persistWrapOrigin();
        else this._persistDesktopPos();
      }
      this._cancelPinball();
      this._hidePinballCatchHud(true);
      this._cancelInteraction();
      this._resetDragState();
      this._bubble?.cancel();
      this._androidBubble?.hide();
      androidShell()?.setInteracting(false);
      this._chatPerformance?.cancel();
    }
    if (!paused && this._running) {
      this._chatBackground?.refreshAuto?.();
      this._lastFrameTime = performance.now();
      this._scheduleFrame();
    }
  }

  /** 壳事件入口（Android 壳经 evaluateJavascript 调用）。 */
  public onShellEvent(event: string): void {
    if (event === 'covered' || event === 'uncovered') {
      // 设置/记录页整屏盖住桌宠：只停渲染循环，不像 pause 那样中断聊天与互动状态。
      const covered = event === 'covered';
      if (this._covered === covered) return;
      this._covered = covered;
      if (covered) this._cancelScheduledFrame();
      this._syncBackgroundMotion();
      // 设置页（另一 WebView）可能已退出登录：回到主界面时对齐聊天的连接状态。
      if (!covered) {
        this._chatView?.syncAuth();
        this._chatBackground?.refreshAuto?.();
      }
      if (!covered && this._running && !this._paused) {
        this._lastFrameTime = performance.now();
        this._scheduleFrame();
      }
      return;
    }
    if (event === 'screen-off' || event === 'pause') this.setPaused(true);
    else if (event === 'screen-on' || event === 'resume') {
      if (platform === 'android') this.applySettings(loadSettings(), this._wrapWindow);
      this.setPaused(false);
      this._reloadAfterContextLoss();
    } else if (event === 'display-changed' && this._wrapWindow) {
      this._canvasRectDirty = true;
      this._applyWindowSettingsAndroid(this._settings, false, true);
    }
  }

  /**
   * 悬浮窗之外的触摸（壳经 ACTION_OUTSIDE 上报，屏幕绝对坐标 CSS px）：
   * 视线跟随到触点。注意 Android 多数版本/ROM 出于隐私只给 (0,0)——
   * 此时无法定向，忽略（窗内触摸的跟随不受影响）。
   */
  public onOutsideTouch(xCss: number, yCss: number): void {
    if (!this._wrapWindow) return;
    if (xCss === 0 && yCss === 0) return; // 坐标被系统抹掉：无法定向
    const n = this._wrapToRefNorm(
      xCss - this._appliedRectX,
      yCss - this._appliedRectY
    );
    this._behavior?.updateLookTarget(n.nx, n.ny);
  }

  public onNativeDragStart(downCssX?: number, downCssY?: number): void {
    handleNativeDragStart(this._shellBridgeHost(), downCssX, downCssY);
  }

  /** 悬浮窗原生拖动期间的节流速度同步（CSS px/s）：驱动 LiftPose 钟摆与晃头。 */
  public onNativeDragMove(vxCss: number, vyCss: number, dtSec = 0.033): void {
    handleNativeDragMove(this._shellBridgeHost(), vxCss, vyCss, dtSec);
  }

  /** 原生贴边动画播完：位置已是终点，持久化。 */
  public onNativeSnapEnd(): void {
    if (!this._nativeSnapping) return;
    this._nativeSnapping = false;
    this._persistWrapOrigin();
  }

  /** 原生贴边动画被抓起打断：窗口停在 (x,y)，原点按窗口实际位移回退。 */
  public onNativeSnapInterrupted(xCss: number, yCss: number): void {
    if (!this._nativeSnapping) return;
    this._nativeSnapping = false;
    this._originCssX += xCss - this._appliedRectX;
    this._originCssY += yCss - this._appliedRectY;
    this._appliedRectX = xCss;
    this._appliedRectY = yCss;
    // 贴边开始时存的是终点，被抓起后以实际停下的位置为准，否则息屏恢复会跳回终点。
    this._persistWrapOrigin();
  }

  public onNativeDragEnd(
    dxCss: number,
    dyCss: number,
    maxSpeedPxPerSec: number,
    cancelled: boolean,
    upCssX?: number,
    upCssY?: number,
    releaseVxCss?: number,
    releaseVyCss?: number,
  ): void {
    handleNativeDragEnd(
      this._shellBridgeHost(),
      dxCss, dyCss, maxSpeedPxPerSec, cancelled, upCssX, upCssY, releaseVxCss, releaseVyCss,
    );
  }

  /** 调整帧率上限（省电模式 15fps）。 */
  public setFpsCap(n: number): void {
    this._fpsCap = Math.min(Math.max(n, 5), 60);
  }

  /**
   * 角色首帧真正上屏后才通知安卓主界面撤掉启动遮罩（悬浮窗壳不处理该动作）。
   * _render 只是把 GL 命令排进队列：弱 GPU 上 2048 贴图上传、着色器编译与首帧绘制
   * 可能再拖几百毫秒，此时撤遮罩会先露出 UI、角色后到。用 WebGL2 fence 等 GPU 做完
   * 首帧，再多等一帧让合成器把它呈现出来；遮罩淡出时角色与 UI 同时可见。
   */
  private _checkFirstFrameShown(): void {
    // 着色器尚未完成异步加载时 drawModel 输出空白，等着色器就绪后再确认首帧上屏。
    if (this._model?.isShaderLoaded === false) return;
    const gl = this._gl;
    if (!this._firstFrameFence) {
      this._firstFrameFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      if (this._firstFrameFence) return;
    } else if (gl.getSyncParameter(this._firstFrameFence, gl.SYNC_STATUS) !== gl.SIGNALED && !gl.isContextLost()) {
      return;
    }
    if (this._firstFrameFence) gl.deleteSync(this._firstFrameFence);
    this._firstFrameFence = null;
    this._readyReported = true;
    requestAnimationFrame(() => {
      // 角色已上屏：聊天 UI 与角色一起淡入，再开始恢复连接（桌宠显示不依赖会话数据）。
      document.body.classList.add('pet-ready');
      this._chatView?.start();
      if (isEmbed) {
        postToHost('ready');
        // 网页访客看到的第一句：问候反应组（挥手 + 当前时段问候语）。
        setTimeout(() => this._playReaction('greet', 'manual'), 600);
      }
      if (platform === 'android' && !this._wrapWindow) androidShell()?.shellAction('pet-ready');
    });
  }

  /** 当前帧间隔（ms）：弹球弹跳中不限帧跑满显示器原生刷新率；其余按交互 60fps 或帧率上限。 */
  private _frameIntervalMs(now: number): number {
    if (this._pinball?.bouncing) return 0;
    return 1000 / (this._deskScale || this._interactionBoost(now) ? 60 : this._fpsCap);
  }

  /**
   * 同一时刻至多一个待执行帧：暂停/遮挡快速切换时不会叠出两条渲染循环。
   * 帧率上限低于屏幕刷新率时先用定时器睡到下一帧前，再用 rAF 对齐垂直同步：
   * 不睡的话 144Hz 屏每秒唤醒 144 次、只有 30 次真正渲染，空转的唤醒同样牵动 GPU 进程。
   */
  private _cancelScheduledFrame(): void {
    if (this._frameTimerId != null) {
      clearTimeout(this._frameTimerId);
      this._frameTimerId = null;
    }
    if (this._frameRafId != null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this._frameRafId);
      this._frameRafId = null;
    }
    this._frameQueued = false;
  }

  private _scheduleFrame(): void {
    if (this._frameQueued) return;
    this._frameQueued = true;
    const now = performance.now();
    const interval = this._frameIntervalMs(now);
    const wait = interval > 0 ? this._lastFrameTime + interval - now - PetApp._frameWakeLeadMs : 0;
    // 弹球弹跳中直连 rAF 对齐原生刷新率，不经 setTimeout 避免定时器抖动掉帧。
    const run = () => {
      this._frameTimerId = null;
      this._frameRafId = requestAnimationFrame((t) => {
        this._frameRafId = null;
        this._frameQueued = false;
        this._frame(t);
      });
    };
    if (interval > 0 && wait > 1) this._frameTimerId = setTimeout(run, wait); else run();
  }

  /** 取消低帧率等待定时器，立刻切到下一帧 rAF（弹球起步零首帧延迟）。 */
  private _kickImmediateFrame(): void {
    if (!this._running || this._paused || this._covered) return;
    if (this._frameTimerId != null) {
      this._cancelScheduledFrame();
      this._scheduleFrame();
    } else if (!this._frameQueued) {
      this._scheduleFrame();
    }
  }
  /** 定时器提前醒来的余量（ms）：覆盖移动端定时器抖动与一个高刷屏 vsync 间隔，交由 rAF 精准对齐节拍。 */
  private static readonly _frameWakeLeadMs = 10;

  private _frame(t: number): void {
    if (!this._running || this._paused || this._covered) return;

    let dt: number;
    if (this._pinball?.bouncing) {
      const rawDt = this._lastFrameTime > 0 && t > this._lastFrameTime
        ? (t - this._lastFrameTime) / 1000
        : (1 / 60);
      dt = Math.min(0.05, Math.max(1 / 240, rawDt));
      this._lastFrameTime = t;
      this._boostUntil = t + 400;
    } else {
      // 画内缩放与互动（拖动/抚摸/点击反应）期间临时升到 60fps，跟手更顺；
      // 结束后回到常规上限。省电模式下互动也不升帧。
      const minInterval = this._frameIntervalMs(t);
      // 定时器提前醒来时若距目标节拍还差超过 2ms，继续挂到下一场 vsync，避免 49.8ms/16.7ms 锯齿跳帧。
      if (this._lastFrameTime > 0 && t - this._lastFrameTime < minInterval - 2) {
        this._scheduleFrame();
        return;
      }
      const elapsedSec = this._lastFrameTime > 0 && t > this._lastFrameTime
        ? (t - this._lastFrameTime) / 1000
        : (minInterval / 1000);
      // 按真实经过时间推进（上限 100ms 防止物理发散），偶发掉帧时不出现慢放顿挫。
      dt = Math.min(0.1, Math.max((minInterval / 1000) * 0.5, elapsedSec));
      // 帧间隔累积推进；欠采样超 1.5 帧时直接对齐当前 vsync，避免下一帧追赶产生短帧抖动。
      this._lastFrameTime += minInterval;
      if (t - this._lastFrameTime > minInterval * 1.5 || this._lastFrameTime > t + minInterval) {
        this._lastFrameTime = t;
      }
    }
    // 舞台矩形与画布尺寸在渲染帧内同步：重置缓冲后立即重绘，合成器永远拿不到空帧。
    // 整帧共享同一份画布矩形快照（稳态零 getBoundingClientRect，变化时仅读一次），消除写读交替回流。
    if (platform === 'tauri') { this._stepDesktopScale(t); this._layoutStage(); }
    const canvasRect = this._readCanvasRect();
    this._resizeCanvas(canvasRect);
    // 每帧从同一个物理坐标源换算；鼠标静止时窗口移动/镜像/拖动结束也能恢复。
    if (this._globalMouse && this._metricsSynced && !this._wrapWindow) {
      const w = canvasRect.width * this._scaleFactor;
      const h = canvasRect.height * this._scaleFactor;
      if (w > 0 && h > 0) this._behavior?.updateLookTarget(
        (this._globalMouse.x - this._winPhysX - canvasRect.left * this._scaleFactor) / w,
        (this._globalMouse.y - this._winPhysY - canvasRect.top * this._scaleFactor) / h);
    }
    this._update(dt);
    if (platform === 'tauri') this._reportChatLayout();
    // 贴合模式先下发窗口矩形（渲染矩阵使用同一套矩形，变化有一帧过渡）
    if (this._wrapWindow) this._syncWrapWindow();
    this._render();
    if (!this._readyReported) this._checkFirstFrameShown();
    this._positionBubble(canvasRect);
    this._positionChatLauncher(canvasRect);
    // 壳命中层：低频上报像素占用掩码（透明区域触摸穿透）
    this._maybeSendHitMask(canvasRect);

    this._scheduleFrame();
  }

  /** 互动升帧：互动进行中、拎起摆动回正期间或刚结束 400ms 内（让收尾补间同样顺滑）。 */
  private _interactionBoost(now: number): boolean {
    if (this._fpsCap >= 60) return false;
    // 省电模式：任何互动（含拖动）都保持 15fps。窗口位置由系统按鼠标频率搬运，
    // 与画布帧率无关；拖动错位的真因已在别处修掉（见 _maybeSendHitMask、LiftPose 子步长）。
    if (this._settings?.batterySaver) return false;
    const active = this._dragging || this._nativeDragging || this._leftDown || this._touchPetting ||
      (this._lift?.active ?? false) || (this._pinball?.active ?? false) ||
      (this._pinball?.squashActive ?? false) || (this._interaction?.isBusy ?? false);
    if (active) this._boostUntil = now + 400;
    return now < this._boostUntil;
  }

  /**
   * 人物当前显示大小相对基准（scale=1，外窗高 675×1.18）的倍数，含缩放补间。
   * 台词气泡字号、宽度都由它推出，三种宿主（桌面外窗/悬浮窗/安卓主界面）口径一致。
   */
  private _shownSizeFactor(): number {
    if (!this._model?.isReady()) return 1;
    const scaleCss = this._modelViewportTransform().scale / this._dpr;
    const baseScaleCss = 675 * PetApp._windowMarginRatio / PetApp._renderMarginRatio / this._model.boundsH;
    return scaleCss / baseScaleCss;
  }

  /**
   * 安卓主界面：舞台高度钉住首个视口，软键盘弹出（WebView 只变矮）时角色位置与大小不变；
   * 宽度变化（旋转屏幕）或视口比钉住值更高（键盘收起后首次）才重钉。
   */
  private _pinMainStageHeight(): void {
    const root = document.documentElement;
    let pinnedW = window.innerWidth;
    let pinnedH = window.innerHeight;
    const pin = () => root.style.setProperty('--stage-h', `${pinnedH}px`);
    pin();
    window.addEventListener('resize', () => {
      if (window.innerWidth !== pinnedW) { pinnedW = window.innerWidth; pinnedH = window.innerHeight; pin(); }
      else if (window.innerHeight > pinnedH) { pinnedH = window.innerHeight; pin(); }
    });
  }

  /** 气泡锚定角色头部，字号与宽度随人物显示大小等比。 */
  private _positionBubble(rect = this._readCanvasRect()): void {
    const app = this;
    const host = (this._bubbleHostCache ??= {
      get bubble() { return app._bubble; },
      get androidBubble() { return app._androidBubble; },
      get chatPanelVisible() { return app._chatView?.panelVisible ?? false; },
      get wrapWindow() { return app._wrapWindow; },
      get dpr() { return app._dpr; },
      get screenW() { return app._screenW; },
      get screenH() { return app._screenH; },
      get bubbleFitKey() { return app._bubbleFitKey; },
      set bubbleFitKey(v) { app._bubbleFitKey = v; },
      get bubbleFitW() { return app._bubbleFitW; },
      set bubbleFitW(v) { app._bubbleFitW = v; },
      get bubbleFitH() { return app._bubbleFitH; },
      set bubbleFitH(v) { app._bubbleFitH = v; },
      getDynamicBounds: () => app._model?.getDynamicBounds() ?? null,
      getViewportTransform: () => app._modelViewportTransform(),
      getShownSizeFactor: () => app._shownSizeFactor(),
      refreshShellMetrics: () => app._refreshShellMetrics(),
      bubbleFontFor: (factor) => bubbleFontFor(factor),
      fitBubble: (el, opts) => fitBubble(el, opts),
    });
    positionDialogueBubble(host, rect);
  }

  /** 聊天入口逐帧钉在脚底并随缩放档位等比缩放。 */
  private _positionChatLauncher(canvasRect?: { left: number; top: number; width: number; height: number }): void {
    const app = this;
    const host = (this._launcherHostCache ??= {
      get launcher() { return app._chatLauncher; },
      get wrapWindow() { return app._wrapWindow; },
      get deskCapacityReady() { return app._deskCapacityReady; },
      get modelBoundsH() { return app._model?.boundsH ?? 1; },
      get renderMarginRatio() { return PetApp._renderMarginRatio; },
      get windowMarginRatio() { return PetApp._windowMarginRatio; },
      get launcherGapCss() { return PetApp._launcherGapCss; },
      get launcherBottomCss() { return app._launcherBottomCss; },
      set launcherBottomCss(v) { app._launcherBottomCss = v; },
      get launcherLeftCss() { return app._launcherLeftCss; },
      set launcherLeftCss(v) { app._launcherLeftCss = v; },
      get launcherScaleK() { return app._launcherScaleK; },
      set launcherScaleK(v) { app._launcherScaleK = v; },
      getStaticBounds: () => app._model?.getStaticBounds() ?? null,
      getShownStageRectCss: () => app._shownStageRectCss(),
      readCanvasRect: () => app._readCanvasRect(),
      markLauncherRectDirty: () => { app._launcherRectDirty = true; },
    });
    positionChatLauncher(host, canvasRect);
  }

  private _update(dt: number): void {
    // 互动层先算平滑值并写入模型通道，模型 update 时统一应用
    this._chatPerformance?.tick();
    this._interaction?.tick(dt * 1000);
    this._stepPinball(dt);
    this._lift?.setHolding(this._dragging || this._nativeDragging);
    this._reduceMotionQuery ??= window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? null;
    const reduceMotion = this._reduceMotionQuery?.matches ?? false;
    this._lift?.update(dt, reduceMotion);
    const windState = (this._dragWindState ??= { windX: 0, windY: 0, active: false });
    const windOpts = (this._dragWindOpts ??= {
      dt: 0,
      reduceMotion: false,
      mirror: false,
      dragging: false,
      nativeDragging: false,
      lift: this._lift,
      pinball: this._pinball,
      state: windState,
      setPhysicsWind: (wx, wy) => { this._model?.setPhysicsWind?.(wx, wy); },
    });
    windOpts.dt = dt;
    windOpts.reduceMotion = reduceMotion;
    windOpts.mirror = Boolean(this._settings?.mirror);
    windOpts.dragging = this._dragging;
    windOpts.nativeDragging = this._nativeDragging;
    windOpts.lift = this._lift;
    windOpts.pinball = this._pinball;
    stepDragPhysicsWind(windOpts);
    this._model?.update(dt);
  }

  /** 模型 → backing-store 像素：渲染与命中反解共享同一变换（复用参数与闭包，避免每帧重复分配）。 */
  private _modelViewportTransform(): ModelViewportTransform {
    const opts = (this._viewportTransformOpts ??= {
      wrapWindow: this._wrapWindow,
      platform,
      chatViewOpen: false,
      canvasWidth: 0,
      canvasHeight: 0,
      dpr: 1,
      contentScaleCss: 0,
      originCssX: 0,
      originCssY: 0,
      appliedRectX: 0,
      appliedRectY: 0,
      boundsAspect: 0,
      boundsH: 1,
      renderMarginRatio: PetApp._renderMarginRatio,
      tweenCss: null,
      getStaticBounds: () => this._model.getStaticBounds(),
    });
    opts.wrapWindow = this._wrapWindow;
    opts.chatViewOpen = Boolean(this._chatView?.isOpen);
    opts.canvasWidth = this._canvas?.width ?? 0;
    opts.canvasHeight = this._canvas?.height ?? 0;
    opts.dpr = this._dpr;
    opts.contentScaleCss = this._contentScaleCss;
    opts.originCssX = this._originCssX;
    opts.originCssY = this._originCssY;
    opts.appliedRectX = this._appliedRectX;
    opts.appliedRectY = this._appliedRectY;
    opts.boundsAspect = this._model?.boundsAspect ?? 0;
    opts.boundsH = this._model?.boundsH ?? 1;
    opts.tweenCss = this._scaleTweenValue();
    return computeModelViewportTransform(opts);
  }

  /** 当前补间值（CSS 口径）；无补间或已播完落定返回 null。 */
  private _scaleTweenValue(now = performance.now()): number | null {
    if (this._deskScale) return this._deskScale.shown;
    const tween = this._scaleTween;
    if (!tween) return null;
    if (tween.start == null) return tween.from;
    const t = Math.min(1, Math.max(0, (now - tween.start) / PetApp._scaleTweenMs));
    if (t >= 1 && tween.settled) {
      this._scaleTween = null;
      if (this._wrapWindow) this._rectDirty = true; // 缩小补间结束：外窗收回终点尺寸
      return null;
    }
    const eased = 1 - (1 - t) ** 3;
    return tween.from + (tween.to - tween.from) * eased;
  }

  /**
   * 拎起姿态的模型矩阵：在基础变换外套上「绕抓取点拉长 + 摆动」。
   * 缓冲坐标未镜像（镜像是画布 CSS 翻转），所以镜像时画面摆角取反。
   */
  private _liftModelMatrix(scale: number, originX: number, originY: number): Float32Array {
    const b = this._model.getStaticBounds();
    const pivot = this._liftPivot ?? {
      x: (b.minX + b.maxX) / 2,
      y: b.maxY - (b.maxY - b.minY) * 0.3,
    };
    return liftMatrix({
      scale, originX, originY,
      pivotX: originX + pivot.x * scale,
      pivotY: originY - pivot.y * scale,
      angleDeg: this._settings.mirror ? -this._lift.angle : this._lift.angle,
      lift: this._lift.lift,
      bounce: this._lift.bounce,
      bounds: b,
      width: this._canvas.width,
      height: this._canvas.height,
    });
  }

  /** 视口坐标 → 模型单位（未叠加拎起姿态；镜像已还原）。 */
  private _modelPointAt(clientX: number, clientY: number): { x: number; y: number } | null {
    if (!this._model?.isReady()) return null;
    const rect = this._canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const { scale, originX, originY } = this._modelViewportTransform();
    let px = (clientX - rect.left) * this._canvas.width / rect.width;
    const py = (clientY - rect.top) * this._canvas.height / rect.height;
    if (this._settings.mirror) px = this._canvas.width - px;
    return { x: (px - originX) / scale, y: (originY - py) / scale };
  }

  /** 给定画布 CSS 尺寸下的自然适配比例（CSS px / 模型单位），与 _modelViewportTransform 同式。 */
  private _naturalScaleCss(width: number, height: number, chatOpen: boolean): number {
    if (!this._model?.isReady()) return 0;
    const fitH = chatOpen ? Math.min(height, width / this._model.boundsAspect) : height;
    return fitH / PetApp._renderMarginRatio / this._model.boundsH;
  }

  /** 以静态脚底为支点的弹球触底压扁参数（保持脚底贴地不浮空）。 */
  private _pinballSquashTransform(
    scale: number,
    originX: number,
    originY: number,
  ): { sx: number; sy: number; footX: number; footY: number; originX: number; originY: number } | null {
    const b = this._model?.isReady() ? (this._model.getStaticBounds?.() ?? null) : null;
    return computePinballSquashTransform(this._pinball, this._isReduceMotion(), b, scale, originX, originY);
  }

  private _render(): void {
    const gl = this._gl;
    if (gl.isContextLost()) return;

    gl.viewport(0, 0, this._canvas.width, this._canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.clearDepth(1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    if (!this._model?.isReady()) return;

    const vpW = this._canvas.width;
    const vpH = this._canvas.height;
    const modelMatrix = this._model.getModelMatrix();
    modelMatrix.loadIdentity();
    const { scale, originX, originY } = this._modelViewportTransform();
    const squash = this._pinballSquashTransform(scale, originX, originY);
    if (this._lift?.active) {
      const m = this._liftModelMatrix(scale, originX, originY);
      if (squash) {
        m[0] *= squash.sx;
        m[4] *= squash.sx;
        m[12] = squash.footX + squash.sx * (m[12] - squash.footX);
        m[1] *= squash.sy;
        m[5] *= squash.sy;
        m[13] = squash.footY + squash.sy * (m[13] - squash.footY);
      }
      modelMatrix.setMatrix(m);
    } else if (squash) {
      modelMatrix.scale(scale * squash.sx, -scale * squash.sy);
      modelMatrix.translate(squash.originX, squash.originY);
    } else {
      modelMatrix.scale(scale, -scale); // 模型 Y 轴朝上，视口 Y 轴朝下
      modelMatrix.translate(originX, originY);
    }

    // 视口像素 -> NDC（y 翻转）
    const projection = (this._projection ??= new CubismMatrix44());
    projection.loadIdentity();
    projection.scale(2.0 / vpW, -2.0 / vpH);
    projection.translate(-1.0, 1.0);

    this._model.draw(projection);
  }

  // ---------- 悬浮窗内容贴合（固定窗口架构） ----------

  /**
   * 固定窗口矩形（CSS px，相对屏幕）。
   *
   * 成熟路线（与 Windows 版/Flutter 版同构）：窗口尺寸只随缩放档位变化，
   * 按静态包围盒 + 余量一次给足——动作在模型画布内活动，全程包容，
   * 逐帧不需要任何 grow/shrink/包络跟踪，从根上杜绝重排抽搐。
   * 透明区域的交互由像素掩码穿透接管（见 _maybeSendHitMask）。
   *
   * 布局：内容区 = 675×1.18×scale（与非贴合模式同基准），静态剪影居中。
   * 新壳气泡使用独立原生窗口，人物只保留动作余量；旧壳继续复用顶部余量并补足气泡空间。
   */
  private _fixedWindowRect(): { x: number; y: number; w: number; h: number } {
    return computeFixedWrapWindowRect({
      bounds: this._model?.getStaticBounds() ?? null,
      contentScaleCss: this._contentScaleCss,
      tweenFrom: this._scaleTween ? this._scaleTween.from : null,
      settingsScale: this._settings.scale,
      boundsAspect: this._model?.isReady() ? this._model.boundsAspect : 512 / 768,
      originCssX: this._originCssX,
      originCssY: this._originCssY,
      hasNativeBubble: this._hasNativeBubble(),
      windowMarginRatio: PetApp._windowMarginRatio,
      renderMarginRatio: PetApp._renderMarginRatio,
      wrapPadX: PetApp._wrapPadX,
      wrapPadTop: PetApp._wrapPadTop,
      wrapPadBottom: PetApp._wrapPadBottom,
      wrapBubbleBand: PetApp._WRAP_BUBBLE_BAND,
    });
  }

  /** 把固定窗口矩形同步给壳。 */
  private _syncWrapWindow(): void {
    syncWrapWindow(this._windowGeometryHost());
  }

  // ---------- 鼠标穿透命中掩码（Windows 壳） ----------

  private _hitMaskHost(): HitMaskHost {
    if (this._hitMaskHostCache) return this._hitMaskHostCache;
    const app = this;
    return (this._hitMaskHostCache = {
      get platform() { return platform; },
      get wrapWindow() { return app._wrapWindow; },
      get cols() { return PetApp._hitMaskCols; },
      get alphaThreshold() { return PetApp._hitMaskAlphaThreshold; },
      get canvas() { return app._canvas; },
      get mirror() { return app._settings.mirror; },
      get modelReady() { return Boolean(app._model?.isReady()); },
      get shadersReady() { return app._model?.isShaderLoaded !== false; },
      get skipSampling() { return app._dragging || app._nativeDragging || Boolean(app._pinball?.bouncing); },
      get interactionBusy() { return app._dragging || Boolean(app._interaction?.isBusy); },
      get actionPlaying() { return Boolean(app._model?.isActionPlaying); },
      get catEarTransitioning() { return Boolean(app._model?.isCatEarTransitioning); },
      get scaleTweening() { return Boolean(app._scaleTween); },
      get fullClickThrough() { return app._fullClickThrough; },
      get catEarsVisible() { return app._catEarsVisible !== false; },
      get winPhysX() { return app._winPhysX; },
      get winPhysY() { return app._winPhysY; },
      get scaleFactor() { return app._scaleFactor; },
      get chatLauncher() { return app._chatLauncher; },
      get shellSyncNotice() { return app._shellSyncNotice; },
      getAndroidShell: () => androidShell(),
      isPointerInteracting: () => app._isPointerInteracting(),
      readCanvasRect: () => app._readCanvasRect(),
      readChatLauncherRect: () => app._readChatLauncherNorm(),
      getExtraHitRects: () => {
        const extra: BoxRect[] = [];
        if (app._chatView) {
          extra.push(...app._chatView.hitRects());
        } else {
          const launcherBox = app._readChatLauncherBox();
          if (launcherBox) extra.push(launcherBox);
        }
        if (app._shellSyncNotice) extra.push(app._shellSyncNotice.getBoundingClientRect());
        return extra;
      },
      get hitMaskCanvas() { return app._hitMaskCanvas; },
      set hitMaskCanvas(v) { app._hitMaskCanvas = v; },
      get hitMaskCtx() { return app._hitMaskCtx; },
      set hitMaskCtx(v) { app._hitMaskCtx = v; },
      get hitMaskData() { return app._hitMaskData; },
      set hitMaskData(v) { app._hitMaskData = v; },
      get hitMaskScratch() { return app._hitMaskScratch; },
      set hitMaskScratch(v) { app._hitMaskScratch = v; },
      get hitMaskVersion() { return app._hitMaskVersion; },
      set hitMaskVersion(v) { app._hitMaskVersion = v; },
      get hitMaskCols() { return app._hitMaskCols; },
      set hitMaskCols(v) { app._hitMaskCols = v; },
      get hitMaskRows() { return app._hitMaskRows; },
      set hitMaskRows(v) { app._hitMaskRows = v; },
      get hitMaskLastMs() { return app._hitMaskLastMs; },
      set hitMaskLastMs(v) { app._hitMaskLastMs = v; },
      get hitMaskSentMs() { return app._hitMaskSentMs; },
      set hitMaskSentMs(v) { app._hitMaskSentMs = v; },
      get hitMaskEmptyMs() { return app._hitMaskEmptyMs; },
      set hitMaskEmptyMs(v) { app._hitMaskEmptyMs = v ?? null; },
      get hitMaskPendingRest() { return app._hitMaskPendingRest; },
      set hitMaskPendingRest(v) { app._hitMaskPendingRest = v; },
      get hitMaskGeometry() { return app._hitMaskGeometry; },
      set hitMaskGeometry(v) { app._hitMaskGeometry = v; },
      get hitMaskRect() { return app._hitMaskRect; },
      set hitMaskRect(v) { app._hitMaskRect = v; },
      get hitMaskInteracting() { return app._hitMaskInteracting; },
      set hitMaskInteracting(v) { app._hitMaskInteracting = v; },
      get hitMaskSend() { return app._hitMaskSend; },
    });
  }

  /** 把渲染 alpha 缩成占用掩码发给壳命中层（变化才发，~8Hz）。 */
  private _maybeSendHitMask(canvasRect?: { left: number; top: number; width: number; height: number }): void {
    maybeSendHitMask(this._hitMaskHost(), canvasRect);
  }

  private _isPointerInteracting(): boolean {
    const petting = this._interaction?.petting.state;
    return this._activePointerId != null || petting === 'pressed' || petting === 'petting'
      || (this._chatView?.pointerActive ?? false);
  }

  /** 缓存读取聊天入口按钮布局：稳态零 getBoundingClientRect 回流，布局/显隐变更才刷新。 */
  private _readChatLauncherBox(): BoxRect | null {
    const launcher = this._chatLauncher;
    if (!launcher || launcher.hidden) {
      this._cachedLauncherHidden = true;
      this._cachedLauncherBox = null;
      this._cachedLauncherNorm = null;
      return null;
    }
    if (this._canvasResizeObserver) {
      if (
        !this._launcherRectDirty &&
        !this._cachedLauncherHidden &&
        this._cachedLauncherViewW === window.innerWidth &&
        this._cachedLauncherViewH === window.innerHeight
      ) {
        return this._cachedLauncherBox;
      }
      const r = launcher.getBoundingClientRect();
      this._cachedLauncherHidden = false;
      this._cachedLauncherViewW = window.innerWidth;
      this._cachedLauncherViewH = window.innerHeight;
      this._launcherRectDirty = false;
      if (r.width > 0 && r.height > 0) {
        this._cachedLauncherBox = { left: r.left, top: r.top, width: r.width, height: r.height };
        this._cachedLauncherNorm = window.innerWidth > 0 && window.innerHeight > 0
          ? [r.left / window.innerWidth, r.top / window.innerHeight, r.width / window.innerWidth, r.height / window.innerHeight]
          : null;
      } else {
        this._cachedLauncherBox = null;
        this._cachedLauncherNorm = null;
      }
      return this._cachedLauncherBox;
    }
    const r = launcher.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? r : null;
  }

  private _readChatLauncherNorm(): [number, number, number, number] | null {
    if (this._canvasResizeObserver) {
      this._readChatLauncherBox();
      return this._cachedLauncherNorm;
    }
    return computeChatLauncherRect(this._chatLauncher);
  }

  /** 只重发缓存掩码，不在输入回调读取/改写渲染缓冲。 */
  private _publishHitMask(): void {
    publishHitMask(this._hitMaskHost());
  }

  /**
   * 事件位置附近是否有角色不透明像素：在触点周围半径内采样渲染缓冲 alpha。
   * 半径按 CSS px 计（鼠标 6、触摸 10，乘 dpr 换到缓冲像素），不随模型缩放变化——
   * 小缩放下手指也点得中，大缩放下头顶透明区也不再被当作角色。
   * 读的是上一帧渲染结果；Android 关闭了 preserveDrawingBuffer，按下时先同步重绘一帧。
   */
  private _isOnCharacter(e: PointerEvent): boolean {
    const gl = this._gl;
    if (!this._model?.isReady() || !gl || gl.isContextLost()) return this._maskOpaqueAt(e);
    return probeGlCharacterAlpha({
      gl,
      frameBuffer: this._frameBuffer,
      canvasWidth: this._canvas.width,
      canvasHeight: this._canvas.height,
      rect: this._canvas.getBoundingClientRect(),
      clientX: e.clientX,
      clientY: e.clientY,
      pointerType: e.pointerType,
      mirror: this._settings.mirror,
      alphaThreshold: PetApp._hitMaskAlphaThreshold,
      beforeRead: platform === 'android' ? () => this._render() : undefined,
    });
  }

  /** 画布不可读（未就绪/上下文丢失）时退回原生穿透掩码；没有掩码则放行。 */
  private _maskOpaqueAt(e: PointerEvent): boolean {
    const r = this._hitMaskRect?.width > 0 ? this._hitMaskRect
      : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    const cols = this._hitMaskCols > 0 ? this._hitMaskCols : PetApp._hitMaskCols;
    return isMaskOpaqueAtPoint(e.clientX, e.clientY, this._hitMaskData, cols, this._hitMaskRows, r);
  }
}
