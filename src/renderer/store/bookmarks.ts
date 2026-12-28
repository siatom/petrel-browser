import { reactive } from 'vue';
import type { BookmarkItem } from '../api/bridge';

export interface BookmarkUiState {
  folder: string | undefined;
  search: string;
  editing: string | undefined;
  folderFormOpen: boolean;
  moveFormOpen: boolean;
  deleteConfirmOpen: boolean;
  pendingDelete: string[];
  selection: Set<string>;
}

export const bookmarkUi = reactive<BookmarkUiState>({
  folder: undefined,
  search: '',
  editing: undefined,
  folderFormOpen: false,
  moveFormOpen: false,
  deleteConfirmOpen: false,
  pendingDelete: [],
  selection: new Set<string>(),
});

export function bookmarkKey(item: BookmarkItem): string {
  return item.id ?? item.url ?? '';
}

export function folderMap(items: BookmarkItem[]): Map<string, BookmarkItem> {
  return new Map(items.filter(item => item.id).map(item => [item.id as string, item]));
}

export function folderPath(id: string | undefined, folders: Map<string, BookmarkItem>): BookmarkItem[] {
  const segments: BookmarkItem[] = [];
  while (id && folders.has(id)) {
    const folder = folders.get(id) as BookmarkItem;
    segments.unshift(folder);
    id = folder.parentId;
  }
  return segments;
}

export function resetBookmarkSelection(): void {
  bookmarkUi.selection = new Set<string>();
  bookmarkUi.moveFormOpen = false;
  bookmarkUi.deleteConfirmOpen = false;
}

export function selectFolder(id: string | undefined): void {
  bookmarkUi.folder = id;
  bookmarkUi.editing = undefined;
  bookmarkUi.search = '';
  resetBookmarkSelection();
  bookmarkUi.folderFormOpen = false;
}
