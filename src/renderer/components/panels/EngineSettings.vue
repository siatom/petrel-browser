<script setup lang="ts">
import { engineMessage, icons, orderedGroups, preferences, resetEngines, swapEngines } from '../../store/engine';
</script>

<template>
  <div id="engine-settings" class="settings-card">
    <header>
      <h2>搜索与AI引擎</h2>
      <button class="settings-link" @click="resetEngines">恢复默认设置</button>
    </header>
    <p>新标签页使用默认引擎。可在组内调整顺序，隐藏的引擎不会出现在地址栏菜单中。</p>
    <section v-for="{ label, items } in orderedGroups" :key="label">
      <h3>{{ label }}</h3>
      <div v-for="(name, index) in items" :key="name" class="engine-row">
        <img :src="icons[name]" width="18" height="18" alt="">
        <span>{{ name }}</span>
        <button v-for="step in [-1, 1]" :key="step" class="move" :disabled="!items[index + step]"
          :aria-label="(step < 0 ? '上移' : '下移') + name" :title="step < 0 ? '上移' : '下移'"
          @click="swapEngines(name, items[index + step])">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path :d="step < 0 ? 'm6 15 6-6 6 6' : 'm6 9 6 6 6-6'"/></svg>
        </button>
        <label :title="preferences.hidden.includes(name) ? '请先取消隐藏' : '设为默认引擎'">
          <input v-model="preferences.primary" type="radio" name="primary-engine" :aria-label="'默认引擎 ' + name"
            :value="name" :disabled="preferences.hidden.includes(name)">默认
        </label>
        <label :title="preferences.primary === name ? '请先选择其他默认引擎' : '从地址栏菜单隐藏'">
          <input v-model="preferences.hidden" type="checkbox" :aria-label="'隐藏' + name"
            :value="name" :disabled="preferences.primary === name">隐藏
        </label>
      </div>
    </section>
    <p v-if="engineMessage" role="status">{{ engineMessage }}</p>
  </div>
</template>

<style scoped>
header, .engine-row, label { display: flex; align-items: center; }
header { justify-content: space-between; margin-bottom: 6px; }
header h2 { margin: 0; }
h3 { margin: 14px 0 3px; font-size: 12px; font-weight: 500; color: var(--muted); }
.engine-row { min-height: 42px; border-top: 1px solid var(--line); font-size: 13px; }
.engine-row span { flex: 1; margin: 0 10px; }
.move { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 6px; }
.move svg { width: 16px; height: 16px; }
.move:enabled:hover { background: var(--hover); }
label { gap: 5px; margin-left: 16px; cursor: pointer; }
label:has(:disabled) { color: var(--muted); opacity: .6; cursor: default; }
label:has(:checked) { color: var(--green); font-weight: 600; }
input { accent-color: var(--green); margin: 0; }
</style>
