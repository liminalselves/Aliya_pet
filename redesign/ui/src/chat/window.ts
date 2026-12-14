import { ChatController } from './controller';
import { ChatView } from './view';
import { MskAuth } from './msk/auth';
import { platform } from '../platform';
import { ChatBackgroundLayer } from '../chat-background';
import { loadSettings, type PetSettings } from '../settings';

const disconnected = { label: '未连接', async *reply(): AsyncGenerator<never> { throw new Error('请先连接 Misskey。'); } };
// 独立原生窗口由 pet 按钮控制显隐，不显示 ChatView 内嵌模式自带的备用入口。
document.body.classList.add('chat-window');
const controller = new ChatController(disconnected);
let storage: Storage | undefined;
try { storage = localStorage; } catch { /* In-memory login remains available. */ }
const view = new ChatView(controller, new MskAuth(storage), () => {}, storage);

// 独立聊天窗：背景作为对话卡内层铺在 .gal-panel 之下，外窗透明区域及点击穿透不受影响。
const panel = view.root.querySelector<HTMLElement>('.gal-panel');
const cardBg = panel
  ? new ChatBackgroundLayer({
    container: panel,
    pinViewport: false,
    surface: 'card',
    onActiveChange: (active) => panel.classList.toggle('has-chat-bg', active),
  })
  : null;
let bgKey = '';
const syncBackground = (s: PetSettings = loadSettings()) => {
  if (!cardBg) return;
  // 桌面隐藏预创建窗口尚未打开前不提前解码背景图片与构建场景 DOM。
  if (platform === 'tauri' && !windowOpenState && !bgKey) return;
  const key = `${s.chatBackground}:${s.chatBackgroundRev ?? 0}:${s.chatBackgroundDim}`;
  if (key !== bgKey) {
    bgKey = key;
    void cardBg.apply(s.chatBackground, s.chatBackgroundDim);
  }
  cardBg.setStill(document.hidden || !!s.batterySaver || (platform === 'tauri' && !windowOpenState));
};
let windowOpenState = false;
if (platform !== 'tauri') syncBackground();
window.addEventListener('storage', () => syncBackground());
window.addEventListener('focus', () => {
  syncBackground();
  cardBg?.refreshAuto();
});
document.addEventListener('visibilitychange', () => {
  syncBackground();
  if (!document.hidden) cardBg?.refreshAuto();
});

// 桌面端预创建隐藏窗保持 isOpen=false，静默完成会话恢复；等原生窗口真正打开再展开视图，
// 避免隐藏态里把 .gal-panel 设为可见并触发退场计时器残留加载占位。
if (platform !== 'tauri') view.setOpen(true);
view.start();
if (platform === 'tauri') {
  const { invoke } = await import('@tauri-apps/api/core');
  const { emitTo, listen } = await import('@tauri-apps/api/event');
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  // 原生窗口开关是权威状态：× 会让 ChatView 进入关闭态，下一次原生 show
  // 必须同步恢复，否则只会露出内嵌模式的备用小按钮。
  // chat-state 会随 busy/typing 变化全量重播，只在 open 跳变时动作；
  // 若已处于打开态（如记录页重播提前 setOpen(true)），走 playEnter 补入场动画。
  let windowOpen = false;
  const relayHitMask = startHitMaskRelay(() => windowOpen);
  const applyWindowOpen = (open: boolean) => {
    if (open === windowOpen) return;
    windowOpen = open;
    windowOpenState = windowOpen;
    syncBackground();
    if (windowOpen) cardBg?.refreshAuto();
    if (view.isOpen !== open) view.setOpen(open);
    else if (open) { view.playEnter(); view.focusInput(); }
    // 隐藏期间轮询暂停，重新出现时立即补报一次掩码（窗口可能已随桌宠移动）。
    if (open) relayHitMask();
  };
  await listen<PetSettings>('settings-changed', e => {
    if (e.payload && typeof e.payload === 'object') syncBackground(e.payload);
  });
  await listen<{ open: boolean }>('chat-state', e => {
    applyWindowOpen(Boolean(e.payload?.open));
  });
  // 兜底：若启动极早期 show_chat 抢在监听安装前完成，按当前原生可见性补对齐。
  if (await getCurrentWindow().isVisible().catch(() => false)) {
    applyWindowOpen(true);
  }
  // 表演提示经壳广播（chat-cue 全局事件），保证 pet 即使未聚焦也能收到。
  controller.onCue = cue => { void invoke('send_chat_cue', { cue }).catch(() => {}); };
  controller.onCancelPerformance = () => { void emitTo('pet', 'chat-cancel', {}); };
  // 卡片随角色显示大小逐帧变化（pet 前端上报，壳换算）：首个布局不补间，之后 CSS 短过渡平滑相邻帧。
  type Layout = { zoom: number; width: number };
  let layoutApplied = false;
  const applyLayout = (layout: Layout | null) => {
    if (!layout || !(layout.zoom > 0)) return;
    if (!layoutApplied) document.body.classList.add('chat-layout-init');
    document.body.style.setProperty('--chat-zoom', String(layout.zoom));
    if (layout.width > 0) document.body.style.setProperty('--chat-width', `${layout.width}px`);
    if (!layoutApplied) {
      layoutApplied = true;
      requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.remove('chat-layout-init')));
    }
    relayHitMask();
  };
  await listen<Layout>('chat-layout', e => applyLayout(e.payload));
  applyLayout(await invoke<Layout | null>('chat_layout').catch((): Layout | null => null));
  // 补间结束补报命中掩码（过渡期间由 500ms 轮询兜底）。
  document.addEventListener('transitionend', e => {
    if ((e.target as Element | null)?.classList?.contains('chat-shell')) relayHitMask();
  });
}

/**
 * 透明区点击穿透：把 GAL 面板与输入框的矩形栅格化为命中掩码上报给壳，
 * 面板外的透明区域点击穿透到下层窗口（chat 外窗高度固定，面板上方的透明区覆盖着 pet）。
 * 面板显隐/伸缩由 ResizeObserver 即时触发，另以 500ms 轮询兜底窗口移动与 DPI 变化；几何未变不发送。
 * 窗口隐藏时轮询跳过（每次都要两次跨进程窗口查询），重新打开时由 chat-layout/ResizeObserver 补报。
 */
const CHAT_MASK_B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function packMaskBitsBase64(cells: Uint8Array): string {
  const byteLen = (cells.length + 7) >> 3;
  const bytes = new Uint8Array(byteLen);
  for (let i = 0; i < cells.length; i++) {
    if (cells[i]) bytes[i >> 3] |= 1 << (i & 7);
  }
  let out = '';
  let i = 0;
  for (; i + 2 < byteLen; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += CHAT_MASK_B64[(n >> 18) & 63] + CHAT_MASK_B64[(n >> 12) & 63]
      + CHAT_MASK_B64[(n >> 6) & 63] + CHAT_MASK_B64[n & 63];
  }
  if (i < byteLen) {
    const b0 = bytes[i];
    const b1 = i + 1 < byteLen ? bytes[i + 1] : 0;
    const n = (b0 << 16) | (b1 << 8);
    out += CHAT_MASK_B64[(n >> 18) & 63] + CHAT_MASK_B64[(n >> 12) & 63]
      + (i + 1 < byteLen ? CHAT_MASK_B64[(n >> 6) & 63] : '=') + '=';
  }
  return out;
}

function startHitMaskRelay(isOpen: () => boolean): () => void {
  const COLS = 64;
  let lastKey = '';
  let pending = false;
  const relay = async () => {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const win = getCurrentWindow();
    // 物理尺寸取原生外窗：页面可能被壳 set_zoom 缩放，innerWidth × scaleFactor 不再等于窗口像素。
    const [pos, size] = await Promise.all([win.outerPosition(), win.outerSize()]);
    const w = window.innerWidth;
    const h = window.innerHeight;
    const rects: DOMRect[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('.gal-panel, .chat-composer')) {
      if (el.offsetParent === null) continue; // hidden 或不可见
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) rects.push(r);
    }
    const key = JSON.stringify([pos.x, pos.y, size.width, size.height, w, h, rects.map(r => [r.left | 0, r.top | 0, r.width | 0, r.height | 0])]);
    if (key === lastKey) return;
    lastKey = key;
    const rows = Math.max(1, Math.round((COLS * h) / Math.max(1, w)));
    const data = new Uint8Array(COLS * rows);
    for (const r of rects) {
      const x0 = Math.max(0, Math.floor((r.left / w) * COLS));
      const x1 = Math.min(COLS - 1, Math.floor((r.right / w) * COLS));
      const y0 = Math.max(0, Math.floor((r.top / h) * rows));
      const y1 = Math.min(rows - 1, Math.floor((r.bottom / h) * rows));
      for (let gy = y0; gy <= y1; gy++) for (let gx = x0; gx <= x1; gx++) data[gy * COLS + gx] = 1;
    }
    const { invoke: call } = await import('@tauri-apps/api/core');
    await call('update_hit_mask', {
      label: 'chat', cols: COLS, rows, dataBits: packMaskBitsBase64(data),
      interacting: false, sticky: true,
      winX: pos.x, winY: pos.y,
      winW: size.width, winH: size.height,
    }).catch(() => {});
  };
  const schedule = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; void relay(); });
  };
  const observer = new ResizeObserver(schedule);
  for (const el of document.querySelectorAll<HTMLElement>('.gal-panel, .chat-composer')) observer.observe(el);
  // 窗口移动/缩放/DPI 变化由原生事件驱动；低频轮询仅作兜底（原先每 500ms 两次跨进程查询）。
  void import('@tauri-apps/api/window').then(({ getCurrentWindow }) => {
    const win = getCurrentWindow();
    const onChange = () => { if (isOpen()) schedule(); };
    win.onMoved(onChange).catch(() => {});
    win.onResized(onChange).catch(() => {});
    win.onScaleChanged(onChange).catch(() => {});
  }).catch(() => {});
  setInterval(() => { if (isOpen()) schedule(); }, 3000);
  return schedule;
}
