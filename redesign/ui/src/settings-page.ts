/**
 * 设置窗口页面（独立 webview）：
 * 改动 → 写 localStorage + emitTo('pet', 'settings-changed') 实时生效；
 * 动作/台词/表情/状态按钮 → emitTo('pet', 'tray-action') 触发 pet 窗口行为；
 * 监听 'settings-changed'（托盘改动经 pet 广播）刷新控件、
 * 'pet-state'（pet 状态变化）刷新状态高亮。
 */

import { type PetSettings, loadSettings, saveSettings } from './settings';
import { platform, androidShell, openUrl, shellAction, notifyPetAction } from './platform';
import { checkForUpdate } from './update/check';
import { OFFICIAL_SITE_URL } from './update/config';
import { openUpdateModal } from './update/dialog';
import {
  DEFAULT_SETTINGS_TAB,
  getSettingsTabs,
  isExplicitOpenTarget,
  isValidSettingsTab,
  resolveOpenTarget,
  type SettingsTabId,
} from './settings/navigation';
import {
  TAB_ICONS,
  createCard,
  createWideAction,
  createActionButton,
  createLabeledRow,
} from './settings/ui';
import { createSettingsBinder } from './settings/context';
import { mountStageSection, mountCharacterSection } from './settings/stage-character-section';
import { mountWindowSection } from './settings/window-section';
import { mountChatAccountCard } from './settings/chat-account';
import { mountChatBackgroundCard } from './settings/chat-background-section';
import './settings.css';
import { showToast } from './toast';

// 平台样式钩子（移动端大字/大行距/顶栏，见 settings.html）
document.body.classList.add(`platform-${platform}`);

type Emit = (event: string, payload: unknown) => void;
type Listen = (event: string, cb: () => void) => void;
/** pet 窗口推送的状态：manual=null 表示自动。 */
type PetStatePayload = { state: string; manual: string | null };

let emitToAll: Emit = () => {};
let onSettingsChanged: Listen = () => {};
let onStateChanged: (cb: (s: PetStatePayload) => void) => void = () => {};
let emitToPet: Emit = () => {};

// Only the desktop shell owns the Tauri event bus.
if (platform === 'tauri') {
  try {
    const ev = await import('@tauri-apps/api/event');
    const targets = ['pet', 'pendant', 'chat', 'records'] as const;
    emitToPet = (event, payload) => {
      ev.emitTo('pet', event, payload).catch(() => {});
    };
    emitToAll = (event, payload) => {
      for (const target of targets) ev.emitTo(target, event, payload).catch(() => {});
    };
    onSettingsChanged = (event, cb) => {
      ev.listen(event, cb).catch(() => {});
    };
    onStateChanged = (cb) => {
      ev
        .listen<PetStatePayload>('pet-state', (e) => {
          if (e.payload && typeof e.payload.state === 'string') cb(e.payload);
        })
        .catch(() => {});
    };
  } catch {
    // 纯浏览器：无跨窗口同步
  }
}

let settings: PetSettings = loadSettings();
const refreshers: Array<() => void> = [];
let hotkeyRecordingActive = false;

function refreshControls(): void {
  for (const fn of refreshers) fn();
}

function update(patch: Partial<PetSettings>): void {
  const enablingPendant = !settings.pendantEnabled && patch.pendantEnabled === true;
  settings = { ...settings, ...patch };
  saveSettings(settings);
  if (platform === 'tauri' && enablingPendant) {
    // 吊坠窗口隐藏时可能已挂起：先唤醒再广播设置变更，确保首次开启即时生效。
    void import('@tauri-apps/api/core')
      .then((m) => m.invoke('wake_pendant'))
      .catch(() => {})
      .finally(() => emitToAll('settings-changed', settings));
  } else {
    emitToAll('settings-changed', settings);
  }
  // 安卓：设置页与桌宠页是两个 WebView，经壳桥转发实时生效
  if (platform === 'android') {
    try {
      androidShell()?.notifySettings?.(JSON.stringify(settings));
    } catch {
      // 旧桥无此方法时静默
    }
  }
}

function trayAction(action: string, extra?: Record<string, unknown>): void {
  emitToPet('tray-action', { action, ...extra });
  // Android：设置页与桌宠页是两个 WebView，经壳桥转发到桌宠页执行
  notifyPetAction({ action, ...extra });
}

const STAGE_AUTO_RETURN_KEY = 'aliya_stage_auto_return';
const SETTINGS_LAST_TAB_KEY = 'aliya_settings_tab';
let stageAutoReturn = (() => {
  try {
    return localStorage.getItem(STAGE_AUTO_RETURN_KEY) !== '0';
  } catch {
    return true;
  }
})();

let returning = 0;
function pulse(button: HTMLElement): void {
  button.classList.remove('sent');
  void button.offsetWidth;
  button.classList.add('sent');
  window.setTimeout(() => button.classList.remove('sent'), 700);
}

function perform(button: HTMLElement, action: string, extra?: Record<string, unknown>): void {
  trayAction(action, extra);
  pulse(button);
  if (platform !== 'android' || !stageAutoReturn || returning) return;
  returning = window.setTimeout(() => {
    returning = 0;
    shellAction('open-main');
  }, 160);
}

const ctx = createSettingsBinder({
  getSettings: () => settings,
  update,
  trayAction,
  perform,
  onRefresh: (fn) => refreshers.push(fn),
  refreshControls,
  setHotkeyRecording: (active) => {
    hotkeyRecordingActive = active;
  },
});

// ---------- 页面骨架（左侧导航 / 顶部横向标签 + 模块化卡片容器） ----------

const app = document.getElementById('app')!;
app.classList.add('settings-shell');

if (platform === 'android') {
  const bar = document.createElement('header');
  bar.className = 'mobile-topbar';
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'back';
  back.setAttribute('aria-label', '返回');
  back.addEventListener('click', () => shellAction('back'));
  const title = document.createElement('span');
  title.className = 'title';
  title.textContent = '设置';
  bar.append(back, title);
  app.appendChild(bar);
}

const tabs = getSettingsTabs(platform);
const tabButtons = new Map<SettingsTabId, HTMLButtonElement>();
const panels = new Map<SettingsTabId, { section: HTMLElement; group: HTMLElement }>();

const nav = document.createElement('nav');
nav.className = 'settings-nav';
nav.setAttribute('aria-label', '设置分组');

const navBrand = document.createElement('div');
navBrand.className = 'nav-brand';
const brandName = document.createElement('span');
brandName.className = 'nav-brand-name';
brandName.textContent = 'Aliya';
const brandSub = document.createElement('span');
brandSub.className = 'nav-brand-sub';
brandSub.textContent = '设置';
navBrand.append(brandName, brandSub);

const navList = document.createElement('div');
navList.className = 'nav-list';
navList.setAttribute('role', 'tablist');

const navFoot = document.createElement('div');
navFoot.className = 'nav-foot';
navFoot.textContent = `v${__APP_VERSION__}`;

nav.append(navBrand, navList, navFoot);

const main = document.createElement('main');
main.className = 'settings-main';
main.tabIndex = -1;
app.append(nav, main);

let activeTab: SettingsTabId = DEFAULT_SETTINGS_TAB;
let onChatTabEnter: () => void = () => {};

const syncNavEdges = () => {
  const max = navList.scrollWidth - navList.clientWidth;
  navList.classList.toggle('more-left', navList.scrollLeft > 1);
  navList.classList.toggle('more-right', max - navList.scrollLeft > 1);
};

const revealNavTab = (tab: HTMLElement) => {
  if (navList.scrollWidth <= navList.clientWidth + 1) return;
  const pad = 20;
  const left = tab.offsetLeft - navList.offsetLeft;
  const target =
    left < navList.scrollLeft + pad
      ? left - pad
      : left + tab.offsetWidth > navList.scrollLeft + navList.clientWidth - pad
        ? left + tab.offsetWidth - navList.clientWidth + pad
        : null;
  if (target !== null) {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    navList.scrollTo({ left: Math.max(0, target), behavior: reduce ? 'auto' : 'smooth' });
  }
};

function selectTab(
  id: SettingsTabId,
  options: { animate?: boolean; focusTab?: boolean; persist?: boolean } = {}
): void {
  activeTab = id;
  if (options.persist !== false) {
    try {
      localStorage.setItem(SETTINGS_LAST_TAB_KEY, id);
    } catch {
      /* ignore */
    }
  }
  for (const [tabId, btn] of tabButtons) {
    const on = tabId === id;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
    btn.tabIndex = on ? 0 : -1;
  }
  for (const [panelId, { section }] of panels) section.hidden = panelId !== id;
  main.scrollTop = 0;

  const activeBtn = tabButtons.get(id);
  if (activeBtn) {
    if (options.focusTab) activeBtn.focus();
    revealNavTab(activeBtn);
  }
  const panel = panels.get(id)?.section;
  if (panel) {
    panel.classList.remove('enter');
    if (options.animate !== false) {
      void panel.offsetWidth;
      panel.classList.add('enter');
    }
  }
  if (id === 'chat') onChatTabEnter();
}

for (const tab of tabs) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'nav-item';
  btn.id = `tab-${tab.id}`;
  btn.dataset.tab = tab.id;
  btn.setAttribute('role', 'tab');
  btn.setAttribute('aria-controls', `panel-${tab.id}`);
  btn.setAttribute('aria-selected', 'false');
  btn.tabIndex = -1;

  const icon = document.createElement('span');
  icon.className = 'nav-icon';
  icon.innerHTML = TAB_ICONS[tab.id];
  const label = document.createElement('span');
  label.className = 'nav-label';
  label.textContent = tab.label;
  btn.append(icon, label);
  btn.addEventListener('click', () => selectTab(tab.id));
  tabButtons.set(tab.id, btn);
  navList.appendChild(btn);

  const section = document.createElement('section');
  section.className = 'settings-panel';
  section.id = `panel-${tab.id}`;
  section.setAttribute('role', 'tabpanel');
  section.setAttribute('aria-labelledby', `tab-${tab.id}`);
  section.hidden = true;

  const head = document.createElement('header');
  head.className = 'panel-head';
  const title = document.createElement('h1');
  title.className = 'panel-title';
  title.textContent = tab.title;
  const desc = document.createElement('p');
  desc.className = 'panel-desc';
  desc.textContent = tab.description;
  head.append(title, desc);

  const group = document.createElement('div');
  group.className = 'card-group';
  section.append(head, group);
  main.appendChild(section);
  panels.set(tab.id, { section, group });
}

navList.addEventListener('scroll', syncNavEdges, { passive: true });
new ResizeObserver(syncNavEdges).observe(navList);
navList.addEventListener(
  'wheel',
  (e) => {
    if (navList.scrollWidth <= navList.clientWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    e.preventDefault();
    navList.scrollLeft += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
  },
  { passive: false }
);
navList.addEventListener('keydown', (e) => {
  const index = tabs.findIndex((t) => t.id === activeTab);
  if (index < 0) return;
  let nextIndex = -1;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') nextIndex = (index + 1) % tabs.length;
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') nextIndex = (index - 1 + tabs.length) % tabs.length;
  else if (e.key === 'Home') nextIndex = 0;
  else if (e.key === 'End') nextIndex = tabs.length - 1;
  if (nextIndex < 0) return;
  e.preventDefault();
  selectTab(tabs[nextIndex].id, { focusTab: true });
});

// ---------- 装配五大设置模块 ----------

const stageSection = mountStageSection(panels.get('stage')!.group, ctx, {
  getAutoReturn: () => stageAutoReturn,
  setAutoReturn: (v) => {
    stageAutoReturn = v;
    try {
      localStorage.setItem(STAGE_AUTO_RETURN_KEY, v ? '1' : '0');
    } catch {
      /* ignore */
    }
  },
});

mountCharacterSection(panels.get('character')!.group, ctx);

const windowSection = mountWindowSection(panels.get('window')!.group, ctx);

const chatGroup = panels.get('chat')!.group;
const chatAccount = mountChatAccountCard(chatGroup, () => activeTab === 'chat');
onChatTabEnter = chatAccount.onTabEnter;
const { agentControls } = chatAccount;

const prefCard = createCard(chatGroup, {
  title: '显示偏好',
  desc: '控制聊天回复与记录中的附加内容',
});
ctx.bindSwitch(
  prefCard.body,
  'showGeneratedImages',
  '显示生成配图',
  '显示回复和记录中的配图及生成按钮；更改后对新回复、重新播放或重新打开的记录生效，不影响表情包和用户附图',
  { ariaLabel: '显示生成配图' }
);
mountChatBackgroundCard(chatGroup, ctx);

// 关于模块（应用信息 / 更新与链接）
{
  const { group } = panels.get('about')!;
  const infoCard = createCard(group);
  const div = document.createElement('div');
  div.className = 'about';
  const aboutHead = document.createElement('div');
  aboutHead.className = 'about-head';
  const brand = document.createElement('b');
  brand.textContent = 'Aliya Pet';
  const meta = document.createElement('span');
  meta.className = 'about-meta';
  meta.textContent = `v${__APP_VERSION__} · ${platform === 'android' ? 'Android' : 'Windows'}`;
  aboutHead.append(brand, meta);
  const copy = document.createElement('p');
  copy.className = 'about-copy';
  copy.innerHTML =
    '本程序为二创桌宠，人物原创为《彼方的她》。<br>Live2D Cubism SDK for Web © Live2D Inc.';
  div.append(aboutHead, copy);
  infoCard.body.appendChild(div);

  const updateCard = createCard(group, {
    title: '更新与链接',
    desc: '检查新版本或前往官方发布页',
  });
  const checkRow = createLabeledRow(updateCard.body, '软件更新');
  const checkBtn = createActionButton('检查更新', async (btn) => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '正在检查…';
    try {
      const result = await checkForUpdate(
        platform === 'android' ? 'android' : 'windows',
        __APP_VERSION__
      );
      if (result.updateAvailable) {
        showToast(`发现新版本 v${result.latest}`);
        if (platform === 'tauri') {
          const { invoke } = await import('@tauri-apps/api/core');
          await invoke('show_update', { payload: result });
        } else {
          openUpdateModal(result);
        }
      } else {
        showToast(`已是最新版本 v${result.latest}`, { kind: 'success' });
      }
    } catch {
      showToast('检查更新失败，请稍后重试', { kind: 'error' });
    } finally {
      btn.disabled = false;
      btn.textContent = '检查更新';
    }
  });
  checkRow.row.appendChild(checkBtn);
  createWideAction(updateCard.body, '打开官网', () => openUrl(OFFICIAL_SITE_URL));
}

// ---------- 外部路由与跨窗口状态同步 ----------

const playWindowEnter = (replayPanel = false) => {
  if (platform === 'android') return;
  app.classList.remove('window-enter');
  void app.offsetWidth;
  app.classList.add('window-enter');
  if (!replayPanel) return;
  const panel = panels.get(activeTab)?.section;
  if (!panel) return;
  panel.classList.remove('enter');
  void panel.offsetWidth;
  panel.classList.add('enter');
};

const openTarget = (target: string) => {
  if (!isExplicitOpenTarget(target)) {
    agentControls.close();
    playWindowEnter(true);
    return;
  }
  const plan = resolveOpenTarget(target);
  if (plan.openSessionControl) agentControls.warm();
  selectTab(plan.tab, { animate: !plan.openSessionControl });
  if (plan.openSessionControl) {
    requestAnimationFrame(() => agentControls.open());
    return;
  }
  playWindowEnter();
  agentControls.close();
};

const initialHashTarget = location.hash ? location.hash.slice(1) : '';
const initialHashPlan = isExplicitOpenTarget(initialHashTarget)
  ? resolveOpenTarget(initialHashTarget)
  : null;
const initialTab = initialHashPlan
  ? initialHashPlan.tab
  : (() => {
      try {
        const saved = localStorage.getItem(SETTINGS_LAST_TAB_KEY);
        return isValidSettingsTab(saved) ? saved : DEFAULT_SETTINGS_TAB;
      } catch {
        return DEFAULT_SETTINGS_TAB;
      }
    })();
if (initialHashPlan?.openSessionControl) agentControls.warm();
selectTab(initialTab, {
  animate: platform !== 'tauri' && !initialHashPlan?.openSessionControl,
  persist: false,
});

if (platform === 'tauri') {
  try {
    const { listen } = await import('@tauri-apps/api/event');
    await listen<{ target?: string }>('settings-open', (event) => {
      // 窗口从隐藏态恢复时同步一次最新设置与游戏模式，避免错过隐藏期间广播的改动。
      settings = loadSettings();
      refreshControls();
      windowSection.refreshGameMode();
      openTarget(event.payload?.target ?? '');
    });
    await listen<{ enabled?: boolean }>('game-mode-changed', (event) => {
      windowSection.applyGameModeFromEvent(Boolean(event.payload?.enabled));
    });
  } catch {
    /* Browser preview has no Tauri event bus. */
  }
  window.addEventListener('keydown', (e) => {
    if (
      e.key === 'Escape' &&
      !e.isComposing &&
      !hotkeyRecordingActive &&
      !document.querySelector('dialog[open]')
    ) {
      void import('@tauri-apps/api/core')
        .then((m) => m.invoke('hide_window'))
        .catch(() =>
          import('@tauri-apps/api/window').then((m) => m.getCurrentWindow().hide()).catch(() => {})
        );
    }
  });
}
window.addEventListener('hashchange', () => openTarget(location.hash.slice(1)));
if (initialHashPlan?.openSessionControl) agentControls.open();

// 托盘改动经 pet 窗口广播 → 刷新控件
onSettingsChanged('settings-changed', () => {
  settings = loadSettings();
  refreshControls();
});

// pet 窗口状态变化（petAI/设置）→ 刷新状态高亮
onStateChanged((s) => stageSection.setManualState(s.manual ?? ''));

// 桌宠页把状态存进共享 localStorage：打开本页即按存档高亮；Android 跨 WebView 无事件总线，
// 另在回到本页/收到 storage 事件时刷新
{
  const readState = () => {
    try {
      const s = JSON.parse(
        localStorage.getItem('aliya_pet_state') ?? 'null'
      ) as PetStatePayload | null;
      if (s && typeof s.state === 'string') stageSection.setManualState(s.manual ?? '');
    } catch {
      // 存储不可用或内容损坏则保持当前高亮
    }
  };
  window.addEventListener('focus', readState);
  window.addEventListener('storage', (e) => {
    if (e.key === 'aliya_pet_state') readState();
  });
  readState();
}
