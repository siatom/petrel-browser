import { act } from '../store/browser';
import type { BookmarkItem } from '../api/bridge';

export const bookmarkDragType = 'application/x-petrel-bookmark';
// 拖动书签悬停在文件夹上后展开菜单的延时，书签栏与文件夹弹层共用。
export const bookmarkDragOpenDelay = 100;

export function onBookmarkDragStart(event: DragEvent, key: string): void {
  event.dataTransfer?.setData(bookmarkDragType, key);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
}

export function onBookmarkDragOver(event: DragEvent, item: BookmarkItem, horizontal: boolean): void {
  if (!event.dataTransfer?.types.includes(bookmarkDragType)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  const element = event.currentTarget as HTMLElement;
  const rect = element.getBoundingClientRect();
  const ratio = horizontal ? (event.clientX - rect.left) / rect.width : (event.clientY - rect.top) / rect.height;
  element.dataset.drop = item.id && ratio > 0.25 && ratio < 0.75 ? 'inside' : ratio < 0.5 ? 'before' : 'after';
}

export function onBookmarkDragLeave(event: DragEvent): void {
  const element = event.currentTarget as HTMLElement;
  if (!element.contains(event.relatedTarget as Node | null)) delete element.dataset.drop;
}

export function onBookmarkDrop(event: DragEvent, targetKey: string): void {
  const element = event.currentTarget as HTMLElement;
  const key = event.dataTransfer?.getData(bookmarkDragType);
  if (!key || !element.dataset.drop) return;
  event.preventDefault();
  event.stopPropagation();
  act('bookmark-reorder', { key, targetKey, position: element.dataset.drop });
  delete element.dataset.drop;
}

export function clearBookmarkDrop(): void {
  for (const target of document.querySelectorAll<HTMLElement>('[data-drop]')) delete target.dataset.drop;
}
