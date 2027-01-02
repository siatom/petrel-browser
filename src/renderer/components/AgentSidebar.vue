<script setup lang="ts">
import { onBeforeUnmount } from 'vue';
import { act } from '../store/browser';
import AgentChatPanel from './AgentChatPanel.vue';
import { t } from '../i18n';

const props = defineProps<{ width: number; position: 'left' | 'right' }>();
let stopResize: (() => void) | undefined;

function startResize(event: MouseEvent): void {
  event.preventDefault();
  const startX = event.clientX;
  const startWidth = props.width;
  const left = props.position === 'left';
  const move = (moveEvent: MouseEvent) => {
    const delta = left ? moveEvent.clientX - startX : startX - moveEvent.clientX;
    act('agent-width', startWidth + delta);
  };
  const up = () => {
    document.removeEventListener('mousemove', move);
    document.removeEventListener('mouseup', up);
    document.body.classList.remove('agent-resizing');
    stopResize = undefined;
  };
  stopResize?.();
  document.body.classList.add('agent-resizing');
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', up);
  stopResize = up;
}

onBeforeUnmount(() => stopResize?.());
</script>

<template>
  <aside id="agent-sidebar" :class="{ 'is-left': props.position === 'left' }" :style="{ width: props.width + 'px' }" :aria-label="t('agent.title')">
    <div class="agent-resize" role="separator" aria-orientation="vertical" :title="t('agent.resize')" @mousedown="startResize"></div>
    <AgentChatPanel entries @close="act('agent-toggle', false)" />
  </aside>
</template>

<style scoped>
#agent-sidebar {
  position: absolute; top: 0; right: 0; bottom: 0; z-index: 5;
  display: flex; flex-direction: column; min-width: 280px;
  background: var(--canvas); border-left: 1px solid var(--line);
  overflow: hidden;
}
#agent-sidebar.is-left { right: auto; left: 0; border-left: 0; border-right: 1px solid var(--line); }
.agent-resize { position: absolute; top: 0; bottom: 0; left: 0; width: 6px; cursor: col-resize; z-index: 6; }
#agent-sidebar.is-left .agent-resize { left: auto; right: 0; }
.agent-resize:hover { background: var(--focus); opacity: .35; }
:global(body.agent-resizing) { cursor: col-resize; user-select: none; }
:global(body.agent-resizing) .agent-resize { background: var(--focus); opacity: .35; }
</style>
