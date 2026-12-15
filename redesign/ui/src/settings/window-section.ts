import {
  type PetSettings,
  clampPendantScale,
  PENDANT_SCALE_MIN,
  PENDANT_SCALE_MAX,
  clampPendantRope,
  PENDANT_ROPE_MIN,
  PENDANT_ROPE_MAX,
} from '../settings';
import {
  platform,
  androidShell,
  isAutoStart,
  setAutoStart,
  shellAction,
} from '../platform';
import { showToast } from '../toast';
import type { SettingsContext } from './context';
import {
  createCard,
  createSwitchRow,
  createSliderRow,
  createWideAction,
  createLabeledRow,
  createActionButton,
  setRowInactive,
  hotkeyFromEvent,
} from './ui';

export interface WindowSectionHandle {
  applyGameModeFromEvent(enabled: boolean): void;
  refreshGameMode(): void;
}

/** 全局快捷键录制行：点按钮后按下组合键；Esc 取消，Backspace/Delete 清除。 */
function mountHotkeyRow(
  parent: HTMLElement,
  ctx: SettingsContext,
  opts: {
    title: string;
    desc: string;
    command: 'set_game_mode_hotkey' | 'set_pinball_mode_hotkey';
    settingKey: 'gameModeHotkey' | 'pinballModeHotkey';
  }
): void {
  const { row } = createLabeledRow(parent, opts.title, opts.desc);
  const btn = createActionButton('');
  let recording = false;

  const show = () => {
    btn.classList.toggle('recording', recording);
    btn.textContent = recording ? '请按下快捷键…' : ctx.getSettings()[opts.settingKey] || '未设置';
  };
  const stop = () => {
    recording = false;
    ctx.setHotkeyRecording(false);
    window.removeEventListener('keydown', onKey, true);
    show();
  };
  const commit = async (hotkey: string) => {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const label = await invoke<string>(opts.command, { hotkey });
      ctx.update({ [opts.settingKey]: label } as Partial<PetSettings>);
      showToast(label ? `${opts.title}已设为 ${label}` : `已清除${opts.title}`, {
        kind: 'success',
      });
    } catch (error) {
      showToast(`设置失败：${String(error)}`, { kind: 'error' });
    }
    show();
  };
  const onKey = (e: KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') {
      stop();
      return;
    }
    if (e.key === 'Backspace' || e.key === 'Delete') {
      stop();
      void commit('');
      return;
    }
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return;
    const hotkey = hotkeyFromEvent(e);
    if (!hotkey) {
      showToast('不支持该按键，请按字母/数字（需搭配 Ctrl/Alt/Shift/Win）或 F1–F24', {
        kind: 'error',
      });
      return;
    }
    stop();
    void commit(hotkey);
  };

  btn.addEventListener('click', () => {
    if (recording) {
      stop();
      return;
    }
    recording = true;
    ctx.setHotkeyRecording(true);
    window.addEventListener('keydown', onKey, true);
    show();
  });
  btn.addEventListener('blur', () => {
    if (recording) stop();
  });

  show();
  row.appendChild(btn);
  ctx.onRefresh(show);
}

function mountAutoStartSwitch(parent: HTMLElement, sub: string): void {
  const { input } = createSwitchRow(
    parent,
    '开机自启',
    sub,
    () => false,
    (v) => {
      // 设置失败时回读系统真实状态，避免开关停在未生效的位置。
      void setAutoStart(v).then(async (ok) => {
        if (!ok) {
          input.checked = (await isAutoStart()) === true;
          showToast('设置开机自启失败，请检查系统权限', { kind: 'error' });
        }
      });
    }
  );
  void isAutoStart().then((v) => {
    input.checked = v === true;
  });
}

function mountBatterySaverSwitch(parent: HTMLElement, ctx: SettingsContext): void {
  ctx.bindSwitch(
    parent,
    'batterySaver',
    '省电模式',
    '帧率上限降为 15fps（屏幕常显的悬浮窗建议开启）'
  );
}

/** 3. 窗口 / 悬浮窗模块。 */
export function mountWindowSection(
  group: HTMLElement,
  ctx: SettingsContext
): WindowSectionHandle {
  let gameModeEnabled = false;
  let gameModeEpoch = 0;
  let syncGameModeCard: (enabled: boolean) => void = () => {};

  const applyGameModeState = (enabled: boolean) => {
    gameModeEnabled = enabled;
    syncGameModeCard(enabled);
  };

  if (platform === 'android') {
    const shell = androidShell();

    // 卡片 1：权限与后台
    const permCard = createCard(group, {
      title: '权限与后台',
      desc: '悬浮窗授权与后台切出行为',
      badge: { text: '已授予', tone: 'success' },
    });
    const permRow = createLabeledRow(permCard.body, '悬浮窗权限', '');
    const permBtn = createActionButton('', () => shellAction('open-overlay-settings'));
    permRow.row.appendChild(permBtn);

    const refreshPerm = () => {
      let granted = true;
      try {
        granted = shell?.isOverlayGranted() !== false;
      } catch {
        granted = true;
      }
      permRow.sub.textContent = granted ? '已授予' : '未授予，悬浮窗无法激活';
      permBtn.textContent = granted ? '查看' : '去开启';
      permCard.setBadge(granted ? '已授予' : '未授予', granted ? 'success' : 'warning');
    };
    refreshPerm();
    window.addEventListener('focus', refreshPerm);

    createSwitchRow(
      permCard.body,
      '退到后台后显示悬浮窗',
      '悬浮窗支持点击、抚摸和拖动；双击回到主界面聊天，菜单退出会完全关闭',
      () => shell?.getPref('overlayOnExit') !== '0',
      (v) => shell?.setPref('overlayOnExit', v ? '1' : '0')
    );

    // 卡片 2：位置与贴边
    const posCard = createCard(group, {
      title: '位置与贴边',
      desc: '控制悬浮窗拖动吸附与复位',
    });
    const syncAndroidPinballBadge = () => {
      if (ctx.getSettings().pinballMode) posCard.setBadge('弹球模式中', 'accent');
      else posCard.setBadge('', 'neutral');
    };
    ctx.onRefresh(syncAndroidPinballBadge);
    ctx.bindSwitch(
      posCard.body,
      'snapEdges',
      '屏幕贴边',
      '拖动自由跟手，松开后平滑靠边；拖出屏幕也会归位，关闭后可停在屏幕外'
    );
    ctx.bindSwitch(
      posCard.body,
      'pinballMode',
      '弹球模式',
      '拖动人物用力甩出后，会在屏幕四壁间按重力碰撞弹跳并落到底边停稳；随时可再抓起',
      {
        onChange: (v) => {
          syncAndroidPinballBadge();
          showToast(v ? '已开启弹球模式' : '已关闭弹球模式');
        },
      }
    );
    syncAndroidPinballBadge();

    createWideAction(posCard.body, '位置重置（移回主屏幕中央）', () => {
      // 贴合模式：petX/petY 是角色原点（非窗口左上角），写屏中心，
      // 悬浮窗下次启动（或服务重建）时在屏幕中央出现
      try {
        if (!shell) throw new Error('shell unavailable');
        const m = JSON.parse(shell.getMetrics()) as { screenW: number; screenH: number };
        const x = Math.round(m.screenW / 2);
        const y = Math.round(m.screenH * 0.45);
        ctx.update({ posX: x, posY: y });
        shell.setPref('petX', String(x));
        shell.setPref('petY', String(y));
        showToast('已重置位置，悬浮窗下次显示时会出现在屏幕中央', { kind: 'success' });
      } catch {
        showToast('位置重置失败，请稍后重试', { kind: 'error' });
      }
    });

    // 卡片 3：系统与性能
    const sysCard = createCard(group, {
      title: '系统与性能',
      desc: '自启与悬浮窗帧率控制',
    });
    mountAutoStartSwitch(sysCard.body, '设备开机后自动显示悬浮窗');
    mountBatterySaverSwitch(sysCard.body, ctx);
  } else {
    // 卡片 1：窗口行为（桌面端）
    const winCard = createCard(group, {
      title: '窗口行为',
      desc: '置顶层级、边缘吸附与位置复位',
    });
    ctx.bindSwitch(winCard.body, 'alwaysOnTop', '置顶显示', '让宠物始终显示在其他窗口之上');
    ctx.bindSwitch(
      winCard.body,
      'snapEdges',
      '屏幕贴边',
      '拖动自由跟手，松开后平滑靠边；拖出屏幕也会归位，关闭后可停在屏幕外'
    );
    createWideAction(winCard.body, '位置重置（移回主屏幕中央）', () => {
      ctx.trayAction('reset-position');
      showToast('已移回屏幕中央', { kind: 'success' });
    });

    // 卡片 2：鼠标吊坠（仅 Windows）
    if (platform === 'tauri') {
      const pendantCard = createCard(group, {
        title: '鼠标吊坠',
        desc: '挂在鼠标指针上的迷你跟随角色',
        badge: {
          text: ctx.getSettings().pendantEnabled ? '已开启' : '已关闭',
          tone: ctx.getSettings().pendantEnabled ? 'accent' : 'neutral',
        },
      });
      const syncPendantRows = () => {
        const enabled = ctx.getSettings().pendantEnabled;
        setRowInactive(pendantScale.row, !enabled);
        setRowInactive(pendantRope.row, !enabled);
        pendantCard.setBadge(enabled ? '已开启' : '已关闭', enabled ? 'accent' : 'neutral');
      };

      ctx.bindSwitch(
        pendantCard.body,
        'pendantEnabled',
        '鼠标吊坠',
        '缩小的人物用绳子挂在鼠标指针上，随移动甩动；不拦截点击，不影响主桌宠',
        { onChange: syncPendantRows }
      );

      const commitPendantScale = (pct: number) => {
        const s = clampPendantScale((Math.round(pct / 5) * 5) / 100);
        pendantScale.setDisplay(Math.round(s * 100));
        ctx.update({ pendantScale: s });
      };
      const pendantScale = createSliderRow(pendantCard.body, {
        label: '吊坠大小',
        ariaLabel: '吊坠大小',
        min: Math.round(PENDANT_SCALE_MIN * 100),
        max: Math.round(PENDANT_SCALE_MAX * 100),
        step: 5,
        value: Math.round(ctx.getSettings().pendantScale * 100),
        withStepButtons: true,
        formatValue: (v) => `${v}%`,
        onInput: commitPendantScale,
        onStep: (dir) =>
          commitPendantScale(Math.round(ctx.getSettings().pendantScale * 100) + dir * 10),
      });

      const commitPendantRope = (px: number) => {
        const n = clampPendantRope(Math.round(px / 5) * 5);
        pendantRope.setDisplay(n);
        ctx.update({ pendantRopeLength: n });
      };
      const pendantRope = createSliderRow(pendantCard.body, {
        label: '连接线长度',
        ariaLabel: '连接线长度',
        min: PENDANT_ROPE_MIN,
        max: PENDANT_ROPE_MAX,
        step: 5,
        value: ctx.getSettings().pendantRopeLength,
        withStepButtons: true,
        formatValue: (v) => `${v}px`,
        onInput: commitPendantRope,
        onStep: (dir) => commitPendantRope(ctx.getSettings().pendantRopeLength + dir * 10),
      });

      syncPendantRows();
      ctx.onRefresh(() => {
        pendantScale.setDisplay(Math.round(ctx.getSettings().pendantScale * 100));
        pendantRope.setDisplay(ctx.getSettings().pendantRopeLength);
        syncPendantRows();
      });
    }

    // 卡片 3：快捷与系统
    const sysCard = createCard(group, {
      title: '快捷与系统',
      desc: '全局快捷键、启动项与帧率控制',
    });
    if (platform === 'tauri') {
      const syncSysBadge = () => {
        if (gameModeEnabled) sysCard.setBadge('游戏模式中', 'warning');
        else if (ctx.getSettings().pinballMode) sysCard.setBadge('弹球模式中', 'accent');
        else sysCard.setBadge('', 'neutral');
      };
      const gameModeInput = createSwitchRow(
        sysCard.body,
        '游戏模式',
        '开启后桌宠与聊天完全穿透且自动收起聊天窗，避免打游戏时误点抢焦点',
        () => gameModeEnabled,
        (v) => {
          const opEpoch = ++gameModeEpoch;
          const prev = gameModeEnabled;
          applyGameModeState(v);
          void import('@tauri-apps/api/core')
            .then((m) => m.invoke('set_game_mode_enabled', { enabled: v }))
            .then(() => {
              if (gameModeEpoch === opEpoch) applyGameModeState(v);
              if (gameModeEnabled === v) showToast(v ? '已开启游戏模式' : '已退出游戏模式');
            })
            .catch(() => {
              if (gameModeEpoch === opEpoch) applyGameModeState(prev);
              showToast('切换游戏模式失败', { kind: 'error' });
            });
        }
      ).input;

      syncGameModeCard = (enabled: boolean) => {
        gameModeInput.checked = enabled;
        syncSysBadge();
      };
      ctx.onRefresh(syncSysBadge);
      syncGameModeCard(gameModeEnabled);

      const refreshGameModeFromShell = () => {
        const queryEpoch = gameModeEpoch;
        void import('@tauri-apps/api/core')
          .then((m) => m.invoke<boolean>('get_game_mode'))
          .then((enabled) => {
            if (gameModeEpoch !== queryEpoch) return;
            applyGameModeState(Boolean(enabled));
          })
          .catch(() => {});
      };
      refreshGameModeFromShell();

      mountHotkeyRow(sysCard.body, ctx, {
        title: '游戏模式快捷键',
        desc: '游戏模式下桌宠和聊天窗口完全不接收鼠标，不会抢走游戏的键盘焦点。也可从托盘切换。字母和数字需搭配 Ctrl / Alt / Shift / Win。',
        command: 'set_game_mode_hotkey',
        settingKey: 'gameModeHotkey',
      });
      ctx.bindSwitch(
        sysCard.body,
        'pinballMode',
        '弹球模式',
        '开启后拖动人物用力甩出时，会在屏幕四壁间像弹球一样碰撞弹跳；保持原大小直立，随时可抓起或按快捷键切换',
        {
          onChange: (v) => {
            syncSysBadge();
            showToast(v ? '已开启弹球模式' : '已关闭弹球模式');
          },
        }
      );
      mountHotkeyRow(sysCard.body, ctx, {
        title: '弹球模式快捷键',
        desc: '随时全局开启/关闭弹球模式（也可从托盘切换）。字母和数字需搭配 Ctrl / Alt / Shift / Win。',
        command: 'set_pinball_mode_hotkey',
        settingKey: 'pinballModeHotkey',
      });
      syncSysBadge();
    }

    mountAutoStartSwitch(sysCard.body, 'Windows 登录后自动启动');
    mountBatterySaverSwitch(sysCard.body, ctx);
  }

  return {
    applyGameModeFromEvent(enabled: boolean) {
      gameModeEpoch += 1;
      applyGameModeState(enabled);
    },
    refreshGameMode() {
      if (platform !== 'tauri') return;
      const queryEpoch = gameModeEpoch;
      void import('@tauri-apps/api/core')
        .then((m) => m.invoke<boolean>('get_game_mode'))
        .then((enabled) => {
          if (gameModeEpoch !== queryEpoch) return;
          applyGameModeState(Boolean(enabled));
        })
        .catch(() => {});
    },
  };
}
