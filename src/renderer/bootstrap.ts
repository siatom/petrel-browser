import type { UiAppearance } from './api/bridge';
import { setLanguage } from './i18n';
import { applyUiAppearance } from './ui-appearance';

export interface WindowAppearance {
  dark?: boolean;
  theme?: string | null;
  language?: unknown;
  ui?: Partial<UiAppearance> | { font?: unknown; size?: unknown } | null;
}

// 独立窗口（弹层与模态对话框）统一的外观初始化：主题、界面语言、界面字体与字号。
export function applyWindowAppearance(appearance: WindowAppearance): void {
  const root = document.documentElement;
  if (appearance.theme === 'dark' || appearance.theme === 'light') root.dataset.theme = appearance.theme;
  else if (appearance.dark !== undefined) root.dataset.theme = appearance.dark ? 'dark' : 'light';
  setLanguage(appearance.language);
  applyUiAppearance(appearance.ui);
}

// 读取主进程写入 URL 的初始化参数（popup-window.js 的 popupBootstrapUrl 与 printDialogUrl）。
export function applyQueryBootstrap(search: string = location.search): void {
  const params = new URLSearchParams(search);
  const theme = params.get('theme');
  if (!params.has('theme') && !params.has('language') && !params.has('uiFont') && !params.has('uiSize')) return;
  applyWindowAppearance({
    theme,
    language: params.get('language'),
    ui: {
      font: params.get('uiFont') ?? undefined,
      size: params.get('uiSize') ?? undefined,
    },
  });
}
