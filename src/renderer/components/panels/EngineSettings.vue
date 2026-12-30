<script setup lang="ts">
import { nextTick, ref } from 'vue';
import {
  addEngine,
  engineMessage,
  moveEngine,
  orderedGroups,
  preferences,
  resetEngines,
  updateEngine,
  type EngineDefinition,
  type EngineKind,
} from '../../store/engine';

interface EditorState {
  id?: string;
  name: string;
  kind: EngineKind;
  template: string;
}

const engineDragType = 'application/x-petrel-engine';
let dragging = '';
const editor = ref<EditorState | null>(null);
const nameInput = ref<HTMLInputElement>();

function onDragStart(event: DragEvent, id: string): void {
  dragging = id;
  event.dataTransfer?.setData(engineDragType, id);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
}

function onDragOver(event: DragEvent, id: string): void {
  if (!event.dataTransfer?.types.includes(engineDragType)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  const element = event.currentTarget as HTMLElement;
  if (dragging === id) {
    delete element.dataset.drop;
    return;
  }
  const rect = element.getBoundingClientRect();
  element.dataset.drop = event.clientY - rect.top < rect.height / 2 ? 'before' : 'after';
}

function onDragLeave(event: DragEvent): void {
  const element = event.currentTarget as HTMLElement;
  if (!element.contains(event.relatedTarget as Node | null)) delete element.dataset.drop;
}

function onDrop(event: DragEvent, target: string): void {
  const element = event.currentTarget as HTMLElement;
  const source = event.dataTransfer?.getData(engineDragType);
  const position = element.dataset.drop;
  delete element.dataset.drop;
  if (!source || !position) return;
  event.preventDefault();
  moveEngine(source, target, position as 'before' | 'after');
}

function clearDrop(): void {
  dragging = '';
  for (const element of document.querySelectorAll<HTMLElement>('.engine-row[data-drop]')) delete element.dataset.drop;
}

function toggleHidden(id: string): void {
  const index = preferences.hidden.indexOf(id);
  if (index >= 0) preferences.hidden.splice(index, 1);
  else if (preferences.primary !== id) preferences.hidden.push(id);
}

function openAdd(): void {
  engineMessage.value = '';
  editor.value = { name: '', kind: 'search', template: '' };
  void nextTick(() => nameInput.value?.focus());
}

function openEdit(engine: EngineDefinition): void {
  engineMessage.value = '';
  editor.value = { id: engine.id, name: engine.name, kind: engine.kind, template: engine.template };
  void nextTick(() => nameInput.value?.focus());
}

function cancelEdit(): void {
  editor.value = null;
}

function submitEditor(): void {
  const value = editor.value;
  if (!value) return;
  const ok = value.id ? updateEngine(value.id, value) : addEngine(value);
  if (ok) editor.value = null;
  else void nextTick(() => nameInput.value?.focus());
}

function reset(): void {
  editor.value = null;
  resetEngines();
}
</script>

<template>
  <div id="engine-settings" class="settings-card">
    <header>
      <h2>搜索与AI引擎</h2>
      <div class="header-actions">
        <button id="engine-add" type="button" class="icon" title="添加引擎" aria-label="添加引擎" @click="openAdd">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
        </button>
        <button id="engine-reset" type="button" class="icon" title="恢复默认设置" aria-label="恢复默认设置" @click="reset">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
        </button>
      </div>
    </header>
    <p>新标签页使用默认引擎。拖动行首图标可在组内调整顺序，隐藏的引擎不会出现在地址栏菜单中。</p>
    <form v-if="editor" id="engine-form" class="engine-editor" @submit.prevent="submitEditor">
      <div class="editor-row">
        <input
          ref="nameInput"
          v-model="editor.name"
          aria-label="引擎名称"
          placeholder="引擎名称"
          maxlength="64"
          autocomplete="off"
          required
        >
        <select v-model="editor.kind" aria-label="引擎类型">
          <option value="search">搜索引擎</option>
          <option value="ai">AI 引擎</option>
        </select>
      </div>
      <div class="editor-row">
        <input
          v-model="editor.template"
          aria-label="搜索地址"
          placeholder="https://example.com/search?q={query}"
          autocomplete="off"
          spellcheck="false"
          required
        >
        <button type="submit" class="icon" title="保存引擎" aria-label="保存引擎">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
        </button>
        <button type="button" class="icon" title="取消编辑" aria-label="取消编辑" @click="cancelEdit">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
      <p class="editor-hint">搜索地址须为 http(s) 链接，并使用 {query} 表示搜索词。</p>
    </form>
    <section v-for="{ label, items } in orderedGroups" :key="label">
      <h3>{{ label }}</h3>
      <div
        v-for="item in items"
        :key="item.id"
        class="engine-row"
        @dragover="onDragOver($event, item.id)"
        @dragleave="onDragLeave"
        @drop="onDrop($event, item.id)"
      >
        <button
          type="button"
          class="handle"
          draggable="true"
          :aria-label="'拖动排序 ' + item.name"
          :title="'拖动排序 ' + item.name"
          @dragstart="onDragStart($event, item.id)"
          @dragend="clearDrop"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/></svg>
        </button>
        <img :src="item.icon" width="18" height="18" alt="">
        <span>{{ item.name }}</span>
        <button
          type="button"
          class="icon option edit"
          :aria-label="'编辑 ' + item.name"
          :title="'编辑 ' + item.name"
          @click="openEdit(item)"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m16 3 5 5M4 20l4-1L21 6a2.8 2.8 0 0 0-4-4L4 15l-1 6Z"/></svg>
        </button>
        <button
          type="button"
          class="icon option default"
          :class="{ 'is-active': preferences.primary === item.id }"
          :aria-label="'默认引擎 ' + item.name"
          :aria-pressed="preferences.primary === item.id"
          :title="preferences.hidden.includes(item.id) ? '请先取消隐藏' : preferences.primary === item.id ? item.name + ' 已是默认引擎' : '将 ' + item.name + ' 设为默认引擎'"
          :disabled="preferences.hidden.includes(item.id)"
          @click="preferences.primary = item.id"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8.5 12 2.5 2.5 4.5-5"/></svg>
        </button>
        <button
          type="button"
          class="icon option hide"
          :class="{ 'is-active': preferences.hidden.includes(item.id) }"
          :aria-label="'隐藏' + item.name"
          :aria-pressed="preferences.hidden.includes(item.id)"
          :title="preferences.primary === item.id ? '请先选择其他默认引擎' : preferences.hidden.includes(item.id) ? '取消隐藏 ' + item.name : '从地址栏菜单隐藏 ' + item.name"
          :disabled="preferences.primary === item.id"
          @click="toggleHidden(item.id)"
        >
          <svg v-if="preferences.hidden.includes(item.id)" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M10.7 5.1A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-2.2 3.2M6.6 6.6A17.5 17.5 0 0 0 2 12s3.5 7 10 7a9.8 9.8 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2M2 2l20 20"/></svg>
          <svg v-else class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>
        </button>
      </div>
    </section>
    <p v-if="engineMessage" role="status">{{ engineMessage }}</p>
  </div>
</template>

<style scoped>
header, .engine-row { display: flex; align-items: center; }
header { justify-content: space-between; margin-bottom: 6px; }
header h2 { margin: 0; }
.header-actions { display: flex; align-items: center; gap: 2px; }
h3 { margin: 14px 0 3px; font-size: 12px; font-weight: 500; color: var(--muted); }
.engine-row { position: relative; min-height: 42px; border-top: 1px solid var(--line); font-size: 13px; }
.engine-row[data-drop=before] { box-shadow: inset 0 2px 0 var(--green); }
.engine-row[data-drop=after] { box-shadow: inset 0 -2px 0 var(--green); }
.engine-row > span { flex: 1; margin: 0 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.handle { display: grid; place-items: center; flex: none; width: 22px; height: 28px; margin-right: 4px; border-radius: 6px; color: var(--muted); cursor: grab; }
.handle:hover { background: var(--hover); color: var(--text); }
.handle:active { cursor: grabbing; }
.handle svg { width: 16px; height: 16px; fill: currentColor; stroke: none; }
.icon { display: grid; place-items: center; flex: none; width: 28px; height: 28px; padding: 0; border-radius: 7px; color: var(--muted); transition: background .15s ease, color .15s ease; }
.icon .lucide-icon { width: 17px; height: 17px; stroke-width: 1.8; }
.icon:not(:disabled):hover { background: var(--hover); color: var(--text); }
.icon + .icon { margin-left: 2px; }
.option.default.is-active { background: var(--subtle); color: var(--green); }
.option.hide.is-active { background: var(--warning); color: var(--text); }
#engine-add:not(:disabled):hover, #engine-reset:not(:disabled):hover { color: var(--green); }
.engine-editor { display: grid; gap: 8px; margin: 2px 0 14px; padding: 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--input); }
.editor-row { display: flex; align-items: center; gap: 6px; }
.editor-row input, .editor-row select { min-width: 0; flex: 1; padding: 7px 9px; border: 1px solid var(--line); border-radius: 7px; background: var(--surface); font-size: 13px; }
.editor-row select { flex: 0 0 auto; }
.editor-row input:focus-visible, .editor-row select:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: 1px; }
.editor-hint { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.6; }
@media (prefers-reduced-motion: reduce) { .icon { transition: none; } }
</style>
