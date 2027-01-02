<script setup lang="ts">
import { computed } from 'vue';
import { activeEngine, engine, engineDisplayName, groups } from '../store/engine';
import { t } from '../i18n';

withDefaults(defineProps<{ id?: string }>(), { id: 'engine' });
const emit = defineEmits<{ change: []; pointerdown: [] }>();
const engineLabel = computed(() => engineDisplayName(activeEngine.value));
</script>

<template>
  <label class="engine-picker" @pointerdown="emit('pointerdown')">
    <img :src="activeEngine.icon" width="16" height="16" alt="" draggable="false">
    <select
      :id="id"
      v-model="engine"
      :title="t('address.switchEngineTitle', { engine: engineLabel })"
      :aria-label="t('address.switchEngineLabel', { engine: engineLabel })"
      @change="emit('change')"
    >
      <optgroup v-for="group in groups" :key="group.label" :label="group.label">
        <option v-for="item in group.items" :key="item.id" :value="item.id" :style="{ '--engine-icon': 'url(&quot;' + item.icon + '&quot;)' }">
          {{ engineDisplayName(item) }}
        </option>
      </optgroup>
    </select>
  </label>
</template>

<style scoped>
.engine-picker {
  position: relative;
  display: grid;
  place-items: center;
  flex: none;
  width: 26px;
  height: 26px;
  margin: 0 -4px 0 -8px;
  border-radius: 6px;
}
.engine-picker:hover, .engine-picker:has(select:open) { background: var(--hover); }
.engine-picker:has(select:focus-visible) { outline: 2px solid var(--focus-strong); }
.engine-picker select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.engine-picker select, .engine-picker select::picker(select) { appearance: base-select; }
.engine-picker select::picker(select) {
  margin-top: 9px;
  min-width: 164px;
  padding: 5px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  color: var(--text);
  box-shadow: 0 4px 14px #0002;
  font-family: var(--ui-font-family, "Segoe UI", "Microsoft YaHei UI", sans-serif);
  font-size: calc(13px * var(--ui-font-scale, 1));
  line-height: 18px;
}
.engine-picker optgroup { padding: 0; color: var(--muted); font-weight: 500; font-family: var(--ui-font-family, "Segoe UI", "Microsoft YaHei UI", sans-serif); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 20px; }
.engine-picker optgroup + optgroup { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--line); }
.engine-picker option {
  color: var(--text);
  font-family: var(--ui-font-family, "Segoe UI", "Microsoft YaHei UI", sans-serif);
  font-size: calc(13px * var(--ui-font-scale, 1));
  line-height: 18px;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 7px 10px;
  border-radius: 6px;
  cursor: pointer;
}
.engine-picker option::before {
  content: "";
  flex: 0 0 16px;
  height: 16px;
  background: var(--engine-icon) center / contain no-repeat;
}
.engine-picker option:checked { background: var(--subtle); color: var(--green); }
.engine-picker option:hover, .engine-picker option:focus-visible { background: var(--hover); }
.engine-picker option::checkmark { order: 1; margin-left: auto; font-size: calc(12px * var(--ui-font-scale, 1)); }
</style>
