<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { act, state } from '../../store/browser';
import { bridge, type PasswordSummary } from '../../api/bridge';

const panelOpen = computed(() => state.panel === 'passwords');
const entries = computed<PasswordSummary[]>(() => panelOpen.value ? state.passwords : []);
const searchRef = ref<HTMLInputElement>();
const query = ref('');
const formRef = ref<HTMLFormElement>();
const originRef = ref<HTMLInputElement>();
const accountRef = ref<HTMLInputElement>();
const valueRef = ref<HTMLInputElement>();
const formOpen = ref(false);
const editing = ref<string | undefined>();
const saving = ref(false);
const secretId = ref<string | null>(null);
const secretValue = ref('');
const statusMessage = ref('');
let editorRequest = 0;

const filtered = computed(() => {
  const keyword = query.value.trim().toLocaleLowerCase();
  return entries.value.filter(entry => (entry.origin + ' ' + entry.username).toLocaleLowerCase().includes(keyword));
});
const emptyText = computed(() => query.value.trim() ? '没有匹配的密码' : '暂无密码');

function hideSecret(): void {
  secretId.value = null;
  secretValue.value = '';
}

function resetForm(): void {
  editorRequest++;
  editing.value = undefined;
  formRef.value?.reset();
  formOpen.value = false;
}

watch(entries, rows => {
  hideSecret();
  if (editing.value && !rows.some(row => row.id === editing.value)) resetForm();
});
watch(query, hideSecret);
watch(panelOpen, (open, wasOpen) => {
  if (open) {
    statusMessage.value = state.passwordStatus;
    return;
  }
  if (wasOpen) {
    hideSecret();
    resetForm();
  }
});
watch(() => state.passwordStatus, message => {
  if (panelOpen.value) statusMessage.value = message;
});

function onSearch(event: Event): void {
  query.value = (event.target as HTMLInputElement).value;
}

function openAdd(): void {
  resetForm();
  hideSecret();
  formOpen.value = true;
  void nextTick(() => originRef.value?.focus());
}

async function edit(entry?: PasswordSummary): Promise<void> {
  resetForm();
  hideSecret();
  const request = editorRequest;
  if (entry) {
    const result = await bridge.managePassword('read', entry.id);
    if (request !== editorRequest || !panelOpen.value) return;
    if (result.error) {
      statusMessage.value = result.error;
      return;
    }
    editing.value = entry.id;
    if (originRef.value) originRef.value.value = entry.origin;
    if (accountRef.value) accountRef.value.value = entry.username;
    if (valueRef.value) valueRef.value.value = result.password ?? '';
  }
  formOpen.value = true;
  void nextTick(() => originRef.value?.focus());
}

async function viewSecret(entry: PasswordSummary): Promise<void> {
  if (secretId.value === entry.id) {
    hideSecret();
    return;
  }
  hideSecret();
  const result = await bridge.managePassword('read', entry.id);
  if (!panelOpen.value) return;
  if (result.error) {
    statusMessage.value = result.error;
    return;
  }
  hideSecret();
  secretId.value = entry.id;
  secretValue.value = result.password ?? '';
}

async function remove(entry: PasswordSummary): Promise<void> {
  const result = await bridge.managePassword('remove', entry.id);
  if (result.error) statusMessage.value = result.error;
  else {
    if (editing.value === entry.id) resetForm();
    statusMessage.value = '密码已删除。';
  }
}

async function submit(): Promise<void> {
  saving.value = true;
  try {
    const result = await bridge.managePassword('save', {
      id: editing.value,
      origin: originRef.value?.value ?? '',
      username: accountRef.value?.value ?? '',
      password: valueRef.value?.value ?? '',
    });
    if (result.error) statusMessage.value = result.error;
    else {
      resetForm();
      statusMessage.value = '密码已保存。';
    }
  } finally {
    saving.value = false;
  }
}

function onWindowBlur(): void {
  hideSecret();
}

onMounted(() => window.addEventListener('blur', onWindowBlur));
onBeforeUnmount(() => window.removeEventListener('blur', onWindowBlur));
</script>

<template>
  <section id="password-panel" :hidden="!panelOpen">
    <div class="page-shell">
    <div class="downloads-heading">
      <h1>密码</h1>
      <div class="bookmark-actions">
        <button id="password-add" :disabled="!state.passwordReady" @click="openAdd">新增</button>
        <button id="dismiss-passwords" class="icon" aria-label="关闭密码面板" @click="act('passwords')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
    </div>
    <label class="field bookmark-search">
      <svg class="lucide-icon search-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></svg>
      <input
        id="password-search"
        ref="searchRef"
        type="search"
        aria-label="搜索密码"
        placeholder="搜索网站或用户名"
        autocomplete="off"
        :value="query"
        @input="onSearch"
      >
    </label>
    <p id="password-status" role="status" :hidden="!statusMessage">{{ statusMessage }}</p>
    <form id="password-form" ref="formRef" :hidden="!formOpen" @submit.prevent="submit">
      <label>网站<input id="password-origin" ref="originRef" type="url" required placeholder="https://example.com" autocomplete="off"></label>
      <label>用户名<input id="password-account" ref="accountRef" type="text" maxlength="512" autocomplete="off"></label>
      <label>密码<input id="password-value" ref="valueRef" type="password" maxlength="4096" required autocomplete="new-password"></label>
      <div class="bookmark-actions">
        <button id="password-save" :disabled="saving">保存</button>
        <button type="button" id="password-cancel" @click="resetForm">取消</button>
      </div>
    </form>
    <p id="password-empty" :hidden="filtered.length > 0">{{ emptyText }}</p>
    <div id="password-list">
      <article v-for="entry in filtered" :key="entry.id" class="bookmark-row password-row">
        <div>
          <strong>{{ entry.origin }}</strong>
          <p>{{ entry.username || '未填写用户名' }}</p>
          <input v-if="secretId === entry.id" :value="secretValue" aria-label="已保存的密码" readonly>
        </div>
        <button type="button" @click="viewSecret(entry)">查看</button>
        <button type="button" @click="edit(entry)">编辑</button>
        <button type="button" @click="remove(entry)">删除</button>
      </article>
    </div>
    </div>
  </section>
</template>
