import type { UiAppearance, UiFontSize } from './api/bridge';

export const UI_FONT_SCALES: Record<UiFontSize, number> = { small: 0.9, standard: 1, large: 1.15 };
export const DEFAULT_UI_FONT_FAMILY = '"Segoe UI", "Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", "Noto Sans CJK SC", system-ui, sans-serif';

function sanitizeFontName(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function resolveScale(value: unknown): number {
  return typeof value === 'string' && value in UI_FONT_SCALES ? UI_FONT_SCALES[value as UiFontSize] : 1;
}

// 将界面字体与字号写入根元素 CSS 变量：基础样式用 --ui-font-family 覆盖字体族，
// 界面字号通过 --ui-font-scale 缩放各处声明的字号，不改动布局尺寸与图标。
export function applyUiAppearance(appearance: Partial<UiAppearance> | { font?: unknown; size?: unknown } | null | undefined): void {
  const root = document.documentElement;
  const name = sanitizeFontName(appearance?.font);
  if (name) root.style.setProperty('--ui-font-family', `"${name}", ${DEFAULT_UI_FONT_FAMILY}`);
  else root.style.removeProperty('--ui-font-family');
  root.style.setProperty('--ui-font-scale', String(resolveScale(appearance?.size)));
}
