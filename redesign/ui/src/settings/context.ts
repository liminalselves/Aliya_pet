import type { PetSettings } from '../settings';
import { createSwitchRow, type SwitchRowHandle } from './ui';

/** 提取 PetSettings 中值为布尔的键名，供声明式开关绑定做类型约束。 */
export type BooleanSettingKey = {
  [K in keyof PetSettings]: PetSettings[K] extends boolean ? K : never;
}[keyof PetSettings];

/** 各设置页签共享的上下文：集中管理配置读写、跨窗口同步与统一控件刷新注册。 */
export interface SettingsContext {
  getSettings(): PetSettings;
  update(patch: Partial<PetSettings>): void;
  trayAction(action: string, extra?: Record<string, unknown>): void;
  perform(button: HTMLElement, action: string, extra?: Record<string, unknown>): void;
  onRefresh(fn: () => void): void;
  refreshControls(): void;
  setHotkeyRecording(active: boolean): void;
  /** 绑定布尔设置项到开关行，并在外部 settings-changed 广播时自动刷新勾选状态。 */
  bindSwitch(
    parent: HTMLElement,
    key: BooleanSettingKey,
    label: string,
    sub: string,
    opts?: {
      ariaLabel?: string;
      onChange?: (value: boolean) => void;
    }
  ): SwitchRowHandle;
}

export function createSettingsBinder(
  base: Omit<SettingsContext, 'bindSwitch'>
): SettingsContext {
  const ctx: SettingsContext = {
    ...base,
    bindSwitch(parent, key, label, sub, opts) {
      const handle = createSwitchRow(
        parent,
        label,
        sub,
        () => ctx.getSettings()[key] === true,
        (v) => {
          ctx.update({ [key]: v } as Partial<PetSettings>);
          opts?.onChange?.(v);
        }
      );
      if (opts?.ariaLabel) handle.input.setAttribute('aria-label', opts.ariaLabel);
      ctx.onRefresh(() => {
        handle.input.checked = ctx.getSettings()[key] === true;
      });
      return handle;
    },
  };
  return ctx;
}
