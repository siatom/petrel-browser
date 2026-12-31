<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { act, state } from '../../store/browser';
import { bridge, type PasswordSummary } from '../../api/bridge';
import { t } from '../../i18n';
import PageWidthToggle from '../PageWidthToggle.vue';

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
const emptyText = computed(() => query.value.trim() ? t('passwords.emptyNoMatch') : t('passwords.empty'));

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
    statusMessage.value = state.passwordMessage || state.passwordStatus;
    return;
  }
  if (wasOpen) {
    hideSecret();
    resetForm();
  }
}, { immediate: true });
watch(() => [state.passwordStatus, state.passwordMessage] as const, () => {
  if (panelOpen.value) statusMessage.value = state.passwordMessage || state.passwordStatus;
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
    statusMessage.value = t('passwords.status.deleted');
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
      statusMessage.value = t('passwords.status.saved');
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
      <h1>{{ t('passwords.title') }}</h1>
      <div class="bookmark-actions">
        <button id="password-import" class="icon" :title="t('passwords.import')" :aria-label="t('passwords.import')" :disabled="!state.passwordReady" @click="act('password-import')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 15v5h14v-5"/></svg>
        </button>
        <button id="password-export" class="icon" :title="t('passwords.export')" :aria-label="t('passwords.export')" :disabled="!state.passwordReady || !entries.length" @click="act('password-export')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V3m-4 4 4-4 4 4M5 15v5h14v-5"/></svg>
        </button>
        <button id="password-add" class="icon" :title="t('passwords.add')" :aria-label="t('passwords.add')" :disabled="!state.passwordReady" @click="openAdd">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
        </button>
        <PageWidthToggle />
        <button id="dismiss-passwords" class="icon" :title="t('passwords.close')" :aria-label="t('passwords.close')" @click="act('passwords')">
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
        :aria-label="t('passwords.search')"
        :placeholder="t('passwords.searchPlaceholder')"
        autocomplete="off"
        :value="query"
        @input="onSearch"
      >
    </label>
    <p id="password-status" role="status" :hidden="!statusMessage">{{ statusMessage }}</p>
    <form id="password-form" ref="formRef" :hidden="!formOpen" @submit.prevent="submit">
      <label>{{ t('passwords.site') }}<input id="password-origin" ref="originRef" type="url" required placeholder="https://example.com" autocomplete="off"></label>
      <label>{{ t('passwords.username') }}<input id="password-account" ref="accountRef" type="text" maxlength="512" autocomplete="off"></label>
      <label>{{ t('passwords.password') }}<input id="password-value" ref="valueRef" type="password" maxlength="4096" required autocomplete="new-password"></label>
      <div class="bookmark-actions">
        <button id="password-save" class="icon" :title="t('passwords.save')" :aria-label="t('passwords.save')" :disabled="saving">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
        </button>
        <button type="button" id="password-cancel" class="icon" :title="t('passwords.cancelEdit')" :aria-label="t('passwords.cancelEdit')" @click="resetForm">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
    </form>
    <p id="password-empty" :hidden="filtered.length > 0">{{ emptyText }}</p>
    <div id="password-list">
      <article v-for="entry in filtered" :key="entry.id" class="bookmark-row password-row">
        <div>
          <strong>{{ entry.origin }}</strong>
          <p>{{ entry.username || t('passwords.usernameEmpty') }}</p>
          <input v-if="secretId === entry.id" :value="secretValue" :aria-label="t('passwords.secretLabel')" readonly>
        </div>
        <button
          type="button" class="icon"
          :title="secretId === entry.id ? t('passwords.hide') : t('passwords.show')"
          :aria-label="(secretId === entry.id ? t('passwords.hideLabel') : t('passwords.showLabel')) + entry.origin"
          @click="viewSecret(entry)"
        >
          <svg v-if="secretId === entry.id" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M10.7 5.1A10.8 10.8 0 0 1 12 5c5 0 8.5 4.5 9 7-.2 1-1 2.4-2.3 3.6M6.2 6.2C4.1 7.6 2.9 9.6 2.5 12c.5 2.5 4 7 9.5 7 1.6 0 3-.4 4.3-1M3 3l18 18M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>
          <svg v-else class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12c.5-2.5 4-7 9.5-7s9 4.5 9.5 7c-.5 2.5-4 7-9.5 7s-9-4.5-9.5-7Z"/><circle cx="12" cy="12" r="3"/></svg>
        </button>
        <button type="button" class="icon" :title="t('passwords.edit')" :aria-label="t('passwords.editLabel') + entry.origin" @click="edit(entry)">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m16 3 5 5M4 20l4-1L21 6a2.8 2.8 0 0 0-4-4L4 15l-1 6Z"/></svg>
        </button>
        <button type="button" class="icon password-delete" :title="t('passwords.delete')" :aria-label="t('passwords.deleteLabel') + entry.origin" @click="remove(entry)">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>
        </button>
      </article>
    </div>
    </div>
  </section>
</template>
