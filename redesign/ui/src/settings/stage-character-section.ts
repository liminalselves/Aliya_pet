import {
  clampScale,
  scaleToPercent,
  percentToScale,
  scaleRangeFor,
} from '../settings';
import { platform, androidShell } from '../platform';
import { ACTIONS, EXPRESSIONS, STATES } from '../catalog';
import type { SettingsContext } from './context';
import {
  createCard,
  createSwitchRow,
  createSliderRow,
  createWideAction,
  createActionGrid,
  createLabeledRow,
  setRowInactive,
} from './ui';

export interface StageSectionHandle {
  setManualState(state: string): void;
}

/** 1. 表演模块（动作与台词 / 表情 / 状态）。 */
export function mountStageSection(
  group: HTMLElement,
  ctx: SettingsContext,
  opts: {
    getAutoReturn(): boolean;
    setAutoReturn(v: boolean): void;
  }
): StageSectionHandle {
  let manualState = '';

  // 卡片 1：动作与台词
  const motionCard = createCard(group, {
    title: '动作与台词',
    desc: '点击立即在桌宠窗口播放',
  });
  createActionGrid(
    motionCard.body,
    ACTIONS.filter((a) => a.kind === 'motion'),
    ({ name }, b) => ctx.perform(b, 'play-action', { name })
  );
  createWideAction(motionCard.body, '随机说一句', (b) => ctx.perform(b, 'random-speech'));
  if (platform === 'android') {
    createSwitchRow(
      motionCard.body,
      '点击后自动回到主界面',
      '触发动作、表情或状态后自动返回桌宠画面；关闭后可留在设置里连续试放',
      opts.getAutoReturn,
      opts.setAutoReturn
    );
  }

  // 卡片 2：表情
  const exprCard = createCard(group, {
    title: '表情',
    desc: '点击临时预览，8 秒后恢复当前状态的表情',
  });
  createActionGrid(
    exprCard.body,
    EXPRESSIONS.filter((e) => e.name !== 'neutral'),
    ({ name }, b) => ctx.perform(b, 'express', { name, duration: 8 })
  );
  createWideAction(exprCard.body, '恢复默认表情', (b) => ctx.perform(b, 'clear-expression'));

  // 卡片 3：状态
  const stateCard = createCard(group, {
    title: '状态',
    desc: '一直保持的表情与待机动作；自动时为平静',
    badge: { text: '自动', tone: 'neutral' },
  });
  const stateButtons = createActionGrid(
    stateCard.body,
    [{ name: '', label: '自动' }, ...STATES],
    ({ name }, b) => {
      manualState = name;
      refreshStateHighlight();
      ctx.perform(b, 'set-state', { name });
    }
  );

  const refreshStateHighlight = () => {
    for (const [name, btn] of stateButtons) {
      btn.classList.toggle('active', name === manualState);
    }
    if (!manualState) {
      stateCard.setBadge('自动', 'neutral');
      return;
    }
    const label = STATES.find((s) => s.name === manualState)?.label ?? manualState;
    stateCard.setBadge(label, 'accent');
  };
  refreshStateHighlight();

  return {
    setManualState(state: string) {
      manualState = state;
      refreshStateHighlight();
    },
  };
}

/** 2. 角色模块（外观与显示 / 透明度与穿透 / 自主行为）。 */
export function mountCharacterSection(group: HTMLElement, ctx: SettingsContext): void {
  // 缩放显示域：设备允许的实际范围 [scaleRangeMin, scaleRangeMax] 线性映射到 10%~100%
  let scaleRangeMin = 0.15;
  let scaleRangeMax = 2;
  const scalePercent = (s: number) => Math.round(scaleToPercent(s, scaleRangeMin, scaleRangeMax));

  // 卡片 1：外观与显示
  const appearanceCard = createCard(group, {
    title: '外观与显示',
    desc: '尺寸、朝向与部件可见性',
  });

  const commitScale = (v: number) => {
    const s = clampScale(Math.min(Math.max(v, scaleRangeMin), scaleRangeMax));
    scaleControl.setDisplay(scalePercent(s));
    ctx.update({ scale: s });
  };
  const scaleControl = createSliderRow(appearanceCard.body, {
    label: '缩放',
    min: 10,
    max: 100,
    step: 1,
    value: scalePercent(ctx.getSettings().scale),
    withStepButtons: true,
    onInput: (pct) => commitScale(percentToScale(pct, scaleRangeMin, scaleRangeMax)),
    onStep: (dir) => {
      const cur = ctx.getSettings().scale;
      commitScale(dir < 0 ? cur / 1.08 : cur * 1.08);
    },
  });
  ctx.onRefresh(() => scaleControl.setDisplay(scalePercent(ctx.getSettings().scale)));

  if (platform === 'android') {
    try {
      const m = JSON.parse(androidShell()?.getMetrics() ?? '') as {
        screenW: number;
        screenH: number;
      };
      if (m.screenW > 0 && m.screenH > 0) {
        // 安卓底部系统栏占 88 逻辑像素，从可用高度里扣掉
        const range = scaleRangeFor(m.screenW, m.screenH - 88);
        scaleRangeMin = range.minS;
        scaleRangeMax = range.maxS;
        ctx.refreshControls();
      }
    } catch {
      // 保持默认范围
    }
  } else {
    import('@tauri-apps/api/window')
      .then(async (m) => {
        let mon: import('@tauri-apps/api/window').Monitor | null = null;
        try {
          mon = await m.currentMonitor();
        } catch {
          mon = null;
        }
        if (!mon) return;
        const range = scaleRangeFor(
          mon.workArea.size.width / mon.scaleFactor,
          mon.workArea.size.height / mon.scaleFactor
        );
        scaleRangeMin = range.minS;
        scaleRangeMax = range.maxS;
        ctx.refreshControls();
      })
      .catch(() => {});
  }

  ctx.bindSwitch(appearanceCard.body, 'mirror', '镜像显示', '左右翻转角色');
  ctx.bindSwitch(
    appearanceCard.body,
    'showCatEars',
    '显示猫耳',
    '关闭后耳朵不再显示，也不会再被戳到'
  );
  ctx.bindSwitch(
    appearanceCard.body,
    'showGlasses',
    '显示黑框眼镜',
    '关闭时不常驻佩戴，播放「划重点」动作时会临时戴上'
  );
  ctx.bindSwitch(
    appearanceCard.body,
    'showChatButton',
    '显示聊天按钮',
    platform === 'android'
      ? '关闭后收起聊天框时不再显示聊天按钮，可从主界面菜单「聊天」重新打开'
      : '关闭后人物脚下不再显示聊天入口，仍可从托盘菜单「打开聊天」进入'
  );

  // 卡片 2：透明度与穿透
  const visibilityCard = createCard(group, {
    title: '透明度与穿透',
    desc: '控制角色可见度与鼠标/触摸穿透',
  });
  const commitOpacity = (v: number) => {
    const n = Math.min(100, Math.max(0, Math.round(v / 5) * 5));
    petOpacity.setDisplay(n);
    ctx.update({ petOpacity: n });
  };
  const petOpacity = createSliderRow(visibilityCard.body, {
    label: '人物透明度',
    sub:
      platform === 'android'
        ? '只影响悬浮窗里的人物，不影响 App 主界面'
        : '只影响桌宠显示，不影响聊天与其他窗口',
    stacked: true,
    withStepButtons: true,
    ariaLabel: '人物透明度',
    min: 0,
    max: 100,
    step: 5,
    value: ctx.getSettings().petOpacity,
    onInput: commitOpacity,
    onStep: (dir) => commitOpacity(ctx.getSettings().petOpacity + dir * 5),
  });
  ctx.onRefresh(() => petOpacity.setDisplay(ctx.getSettings().petOpacity));

  ctx.bindSwitch(
    visibilityCard.body,
    'fullClickThrough',
    '人物完全穿透',
    '关闭：人物可以正常互动，透明区域仍然穿透。开启：整个人物都允许鼠标穿透，聊天窗口仍可正常使用。0% 时自动穿透，请通过托盘或 App 设置恢复。' +
      (platform === 'android'
        ? 'Android 12+ 完全穿透会自动降低人物可见度；独立气泡覆盖处仍受系统触摸安全限制。'
        : '')
  );

  // 卡片 3：自主行为
  const behaviorCard = createCard(group, {
    title: '自主行为',
    desc: '未操作时的自动动作与对话频率',
  });
  ctx.bindSwitch(
    behaviorCard.body,
    'autoActions',
    '自动随机动作',
    '角色每隔一段时间自己表演动作'
  );

  let speechRow: HTMLElement | null = null;
  const syncSpeechRow = () => setRowInactive(speechRow, !ctx.getSettings().randomSpeech);

  ctx.bindSwitch(behaviorCard.body, 'randomSpeech', '随机台词', '每隔一段时间主动说一句话', {
    onChange: syncSpeechRow,
  });

  const speechLabeled = createLabeledRow(behaviorCard.body, '台词间隔', '单位：分钟，1–120');
  speechRow = speechLabeled.row;
  const stepper = document.createElement('div');
  stepper.className = 'stepper';
  const dec = document.createElement('button');
  dec.type = 'button';
  dec.textContent = '−';
  dec.setAttribute('aria-label', '减少间隔');
  const inc = document.createElement('button');
  inc.type = 'button';
  inc.textContent = '+';
  inc.setAttribute('aria-label', '增加间隔');
  const num = document.createElement('input');
  num.className = 'num';
  num.type = 'number';
  num.inputMode = 'numeric';
  num.min = '1';
  num.max = '120';
  num.setAttribute('aria-label', '台词间隔（分钟）');

  const syncMinutesControls = () => {
    const mins = ctx.getSettings().randomSpeechMinutes;
    num.value = String(mins);
    dec.disabled = mins <= 1;
    inc.disabled = mins >= 120;
    syncSpeechRow();
  };
  const commitMinutes = (v: number) => {
    const cur = ctx.getSettings().randomSpeechMinutes;
    const clamped = Math.min(Math.max(Math.round(v) || cur, 1), 120);
    num.value = String(clamped);
    dec.disabled = clamped <= 1;
    inc.disabled = clamped >= 120;
    if (clamped !== cur) ctx.update({ randomSpeechMinutes: clamped });
  };
  num.addEventListener('change', () => commitMinutes(Number(num.value)));
  num.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') num.blur();
  });
  dec.addEventListener('click', () => commitMinutes(ctx.getSettings().randomSpeechMinutes - 1));
  inc.addEventListener('click', () => commitMinutes(ctx.getSettings().randomSpeechMinutes + 1));
  stepper.append(dec, num, inc);
  speechLabeled.row.appendChild(stepper);

  syncMinutesControls();
  ctx.onRefresh(syncMinutesControls);
}
