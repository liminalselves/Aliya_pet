import { platform } from '../platform';
import {
  AUTO_BACKGROUND,
  CHAT_SCENES,
  CUSTOM_BACKGROUND,
  NO_BACKGROUND,
  deleteCustomBackground,
  loadCustomBackground,
  resolveAutoScene,
  saveCustomBackground,
  type ChatScene,
} from '../chat-background';
import { showToast } from '../toast';
import type { SettingsContext } from './context';
import {
  createCard,
  createSliderRow,
  createActionButton,
  armTwoStepButton,
  setRowInactive,
  type SliderRowHandle,
} from './ui';

/** 聊天背景设置卡片（全端通用：动态场景、主题插画、时段自动匹配、自定义图片与暗化）。 */
export function mountChatBackgroundCard(group: HTMLElement, ctx: SettingsContext): void {
  const bgDesc =
    platform === 'android'
      ? '主界面与记录页内置场景、插画、自定义图及暗化强度'
      : platform === 'tauri'
        ? '对话面板与记录窗口内置场景、插画、自定义图及暗化强度'
        : '舞台与记录页内置场景、插画、自定义图及暗化强度';
  const bgCard = createCard(group, { title: '聊天背景', desc: bgDesc });

  const groupsWrap = document.createElement('div');
  groupsWrap.setAttribute('role', 'radiogroup');
  groupsWrap.setAttribute('aria-label', '聊天背景');
  bgCard.body.appendChild(groupsWrap);

  const addSectionGrid = (heading: string, extraClass = '') => {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = heading;
    const grid = document.createElement('div');
    grid.className = `bg-grid ${extraClass}`.trim();
    groupsWrap.append(hint, grid);
    return grid;
  };

  const baseGrid = addSectionGrid('模式与自定义', 'bg-grid-base');
  const autoNote = document.createElement('p');
  autoNote.className = 'bg-auto-note';
  autoNote.hidden = true;
  groupsWrap.appendChild(autoNote);

  const actions = document.createElement('div');
  actions.className = 'bg-actions';
  groupsWrap.appendChild(actions);

  const animatedGrid = addSectionGrid('动态场景', 'bg-grid-animated');
  const illusGrid = addSectionGrid('主题插画', 'bg-grid-illus');

  const status = document.createElement('p');
  status.className = 'hint bg-status';
  status.setAttribute('role', 'status');

  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = 'image/*';
  picker.hidden = true;
  bgCard.body.appendChild(picker);

  let customUrl: string | null = null;
  let hasCustom = false;
  let lastAutoSceneId = '';
  const tiles = new Map<string, HTMLButtonElement>();

  const sceneThumbnail = (scene: ChatScene): HTMLElement => {
    if (scene.kind === 'illustration' && scene.imageUrl) {
      const img = document.createElement('img');
      img.className = 'bg-thumb-img';
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.src = scene.imageUrl;
      if (scene.focusPosition) img.style.objectPosition = scene.focusPosition;
      return img;
    }
    return scene.build();
  };

  const tile = (
    targetGrid: HTMLElement,
    id: string,
    name: string,
    preview: HTMLElement | null,
    extraClass = ''
  ) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `bg-tile ${extraClass}`.trim();
    b.setAttribute('role', 'radio');
    const thumb = document.createElement('span');
    thumb.className = 'bg-thumb';
    if (preview) thumb.append(preview);
    const label = document.createElement('span');
    label.className = 'bg-name';
    label.textContent = name;
    b.append(thumb, label);
    targetGrid.appendChild(b);
    tiles.set(id, b);
    return b;
  };

  let dimHandle!: SliderRowHandle;
  const sync = () => {
    const s = ctx.getSettings();
    const autoMatch = resolveAutoScene();
    const autoTile = tiles.get(AUTO_BACKGROUND);
    if (autoTile) {
      const autoThumb = autoTile.querySelector<HTMLElement>('.bg-thumb')!;
      autoThumb.dataset.autoBadge = autoMatch.periodName;
      if (autoMatch.scene.id !== lastAutoSceneId) {
        lastAutoSceneId = autoMatch.scene.id;
        autoThumb.replaceChildren(sceneThumbnail(autoMatch.scene));
      }
    }
    const isAuto = s.chatBackground === AUTO_BACKGROUND;
    autoNote.hidden = !isAuto;
    if (isAuto) {
      autoNote.textContent = `当前时段为「${autoMatch.periodName}」，已匹配「${autoMatch.scene.name}」（清晨·轨道晨晓 / 昼间·深空培育室 / 黄昏·永恒黄昏 / 夜航·星舰观测室 / 深夜·星海月湾）`;
    }

    for (const [id, b] of tiles) {
      const on = s.chatBackground === id;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
      b.querySelector('.bg-scene')?.classList.toggle('still', !on);
    }
    const custom = tiles.get(CUSTOM_BACKGROUND)!;
    const thumb = custom.querySelector<HTMLElement>('.bg-thumb')!;
    thumb.style.backgroundImage = customUrl ? `url("${customUrl}")` : '';
    custom.classList.toggle('empty', !hasCustom);
    custom.querySelector('.bg-name')!.textContent = hasCustom ? '自定义' : '上传图片';
    actions.hidden = !hasCustom;
    setRowInactive(dimHandle.row, s.chatBackground === NO_BACKGROUND);
  };

  const selectBg = (id: string) => {
    ctx.update({ chatBackground: id });
    sync();
  };

  tile(baseGrid, NO_BACKGROUND, '无背景', null, 'plain').addEventListener('click', () =>
    selectBg(NO_BACKGROUND)
  );
  tile(baseGrid, AUTO_BACKGROUND, '随时间流转', null, 'auto').addEventListener('click', () =>
    selectBg(AUTO_BACKGROUND)
  );
  tile(baseGrid, CUSTOM_BACKGROUND, '上传图片', null, 'custom').addEventListener('click', () => {
    if (hasCustom) selectBg(CUSTOM_BACKGROUND);
    else picker.click();
  });

  for (const p of CHAT_SCENES) {
    const targetGrid = p.kind === 'illustration' ? illusGrid : animatedGrid;
    tile(targetGrid, p.id, p.name, sceneThumbnail(p)).addEventListener('click', () =>
      selectBg(p.id)
    );
  }

  const replace = createActionButton('更换自定义图', () => picker.click());
  const remove = createActionButton('删除自定义图');
  armTwoStepButton(remove, '再点一次删除', () => {
    void (async () => {
      try {
        await deleteCustomBackground();
      } catch {
        /* 已不存在 */
      }
      hasCustom = false;
      if (customUrl) URL.revokeObjectURL(customUrl);
      customUrl = null;
      const cur = ctx.getSettings();
      ctx.update({
        chatBackground: cur.chatBackground === CUSTOM_BACKGROUND ? NO_BACKGROUND : cur.chatBackground,
        chatBackgroundRev: (cur.chatBackgroundRev ?? 0) + 1,
      });
      status.textContent = '';
      sync();
      showToast('已删除自定义背景');
    })();
  });
  actions.append(replace, remove);

  picker.addEventListener('change', async () => {
    const file = picker.files?.[0];
    picker.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      showToast('请选择图片文件', { kind: 'error' });
      return;
    }
    status.textContent = '正在处理图片…';
    bgCard.body.appendChild(status);
    try {
      const saved = await saveCustomBackground(file);
      if (customUrl) URL.revokeObjectURL(customUrl);
      customUrl = URL.createObjectURL(saved);
      hasCustom = true;
      ctx.update({
        chatBackground: CUSTOM_BACKGROUND,
        chatBackgroundRev: (ctx.getSettings().chatBackgroundRev ?? 0) + 1,
      });
      status.textContent = '';
      status.remove();
      showToast('已应用自定义背景', { kind: 'success' });
    } catch (e) {
      status.remove();
      showToast(e instanceof Error && e.message ? e.message : '图片保存失败，请重试', {
        kind: 'error',
      });
    }
    sync();
  });

  dimHandle = createSliderRow(bgCard.body, {
    label: '背景暗化',
    ariaLabel: '背景暗化',
    min: 0,
    max: 80,
    step: 5,
    value: Math.round(ctx.getSettings().chatBackgroundDim * 100),
    withStepButtons: false,
    onInput: (v) => ctx.update({ chatBackgroundDim: v / 100 }),
  });

  ctx.onRefresh(() => {
    dimHandle.setDisplay(Math.round(ctx.getSettings().chatBackgroundDim * 100));
    sync();
  });

  sync();
  window.addEventListener('focus', sync);
  void loadCustomBackground().then((blob) => {
    if (!blob) return;
    hasCustom = true;
    customUrl = URL.createObjectURL(blob);
    sync();
  });
}
