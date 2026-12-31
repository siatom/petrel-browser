import { reactive } from 'vue';

export type PageWidthMode = 'standard' | 'wide';

const storageKey = 'petrel.pageWidth';

function readMode(): PageWidthMode {
  try {
    return localStorage.getItem(storageKey) === 'wide' ? 'wide' : 'standard';
  } catch {
    return 'standard';
  }
}

export const pageWidthView = reactive<{ mode: PageWidthMode }>({ mode: 'standard' });

// 页面宽度通过根元素上的 data-page-width 属性切换，CSS 变量统一控制各内置页面内容宽度。
export function applyPageWidth(): void {
  document.documentElement.dataset.pageWidth = pageWidthView.mode;
}

export function setPageWidth(mode: PageWidthMode): void {
  pageWidthView.mode = mode;
  applyPageWidth();
  try {
    localStorage.setItem(storageKey, mode);
  } catch {
    // 存储不可用时仅当前会话生效。
  }
}

export function togglePageWidth(): void {
  setPageWidth(pageWidthView.mode === 'wide' ? 'standard' : 'wide');
}

pageWidthView.mode = readMode();
applyPageWidth();
