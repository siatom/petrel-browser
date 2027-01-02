<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { act, state } from '../../store/browser';
import { t } from '../../i18n';
import { bridge } from '../../api/bridge';
import petrelIcon from '../../../../assets/branding/petrel-icon-160.png';

const props = withDefaults(defineProps<{ resetToken?: number; active?: boolean }>(), { resetToken: 0, active: false });
const busy = computed(() => ['checking', 'downloading', 'installing'].includes(state.about.status));
const checkDisabled = computed(() => busy.value || state.about.status === 'ready');
const statusText = computed(() => state.about.message || (state.about.status === 'idle' ? t('about.statusIdle') : ''));
const defaultBrowserBadge = computed(() => {
  const browser = state.defaultBrowser;
  if (!browser.ready) return t('settings.defaultBrowser.badge.checking');
  if (!browser.supported) return t('settings.defaultBrowser.badge.unsupported');
  return browser.isDefault ? t('settings.defaultBrowser.badge.isDefault') : t('settings.defaultBrowser.badge.notDefault');
});
const defaultBrowserDetail = computed(() => {
  const browser = state.defaultBrowser;
  if (!browser.ready) return t('settings.defaultBrowser.detail.checking');
  if (!browser.supported) return t('settings.defaultBrowser.detail.unsupported');
  if (browser.isDefault) return '';
  if (browser.readonly) return t('settings.defaultBrowser.detail.readonly');
  if (browser.registered) return t('settings.defaultBrowser.detail.registered');
  return t('settings.defaultBrowser.detail.unregistered');
});
const error = ref('');
const showUpdateBanner = computed(() => ['available', 'ready'].includes(state.about.status) && Boolean(state.about.message));

async function manage(action: string, value?: unknown): Promise<void> {
  error.value = '';
  try {
    const result = await bridge.manageAbout(action, value);
    if (result.error) error.value = result.error;
  } catch {
    error.value = t('common.actionFailed');
  }
}

function onAutoCheck(event: Event): void {
  void manage('auto-check', (event.target as HTMLInputElement).checked);
}

// 进入「关于」页面时自动检查更新，发现新版本在页面顶部提醒；同一会话内限制检查频率。
const AUTO_CHECK_INTERVAL = 10 * 60 * 1000;
const AUTO_CHECK_KEY = 'petrel:about-auto-check-at';
watch(() => props.active, active => {
  if (!active) return;
  if (!state.about.autoCheck) return;
  if (!['idle', 'up-to-date', 'error'].includes(state.about.status)) return;
  const now = Date.now();
  const last = Number(sessionStorage.getItem(AUTO_CHECK_KEY) || 0);
  if (now - last < AUTO_CHECK_INTERVAL) return;
  sessionStorage.setItem(AUTO_CHECK_KEY, String(now));
  void manage('check');
}, { immediate: true });

// 页面右上角「恢复默认」按钮触发：恢复默认开启“自动检查更新”。
watch(() => props.resetToken, () => {
  if (state.about.autoCheck) return;
  void manage('auto-check', true);
});
</script>

<template>
  <div class="about-settings">
    <div class="settings-card about-brand">
      <img :src="petrelIcon" width="52" height="52" alt="" draggable="false">
      <div>
        <h2>Petrel</h2>
        <p>{{ t('about.subtitle') }}</p>
      </div>
    </div>
    <div v-if="showUpdateBanner" class="about-update-banner" role="alert">
      <svg class="about-update-banner-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>
      </svg>
      <p>{{ state.about.message }}</p>
      <button v-if="state.about.status === 'available' && state.about.canInstall" class="about-action primary" type="button"
        :title="t('about.download')" :aria-label="t('about.download')" @click="manage('download')">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>
        </svg>
      </button>
      <button v-else-if="state.about.status === 'ready'" class="about-action primary" type="button"
        :title="t('about.install')" :aria-label="t('about.install')" @click="manage('install')">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="10"/><path d="m16 12-4-4-4 4"/><path d="M12 16V8"/>
        </svg>
      </button>
      <button v-else-if="state.about.status === 'available' && state.about.releaseUrl" class="about-action" type="button"
        :title="t('about.openRelease')" :aria-label="t('about.openRelease')" @click="manage('open-release')">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
        </svg>
      </button>
    </div>
    <div class="settings-card">
      <h2>{{ t('settings.defaultBrowser.section') }}</h2>
      <p>{{ t('settings.defaultBrowser.description') }}</p>
      <div
        class="default-browser-status"
        :class="{ 'is-default': state.defaultBrowser.ready && state.defaultBrowser.supported && state.defaultBrowser.isDefault }"
        role="status"
        aria-live="polite"
      >
        <span class="default-browser-badge">
          <svg v-if="!state.defaultBrowser.ready" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
          </svg>
          <svg v-else-if="state.defaultBrowser.supported && state.defaultBrowser.isDefault" class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M21.801 10A10 10 0 1 1 17 3.335"/>
            <path d="m9 11 3 3L22 4"/>
          </svg>
          <svg v-else class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="10"/>
            <path d="M12 16v-4"/>
            <path d="M12 8h.01"/>
          </svg>
          <span>{{ defaultBrowserBadge }}</span>
        </span>
        <p v-if="defaultBrowserDetail">{{ defaultBrowserDetail }}</p>
        <p v-if="state.defaultBrowser.ready && state.defaultBrowser.supported && !state.defaultBrowser.isDefault && !state.defaultBrowser.readonly && state.defaultBrowser.registered" class="default-browser-registered">
          {{ t('settings.defaultBrowser.registeredNote') }}
        </p>
        <button
          v-if="state.defaultBrowser.ready && state.defaultBrowser.supported && !state.defaultBrowser.isDefault && !state.defaultBrowser.readonly"
          class="settings-link"
          @click="act('default-browser-set')"
        >{{ t('settings.defaultBrowser.setDefault') }}</button>
      </div>
      <p v-if="state.defaultBrowser.message" class="settings-meta" role="status">{{ state.defaultBrowser.message }}</p>
    </div>
    <div class="settings-card">
      <h2>{{ t('about.versionSection') }}</h2>
      <p>{{ t('about.version', { version: state.about.version }) }}</p>
      <div class="about-row">
        <svg class="about-icon" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M15 3h6v6"/><path d="M10 14 21 3"/>
          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
        </svg>
        <span class="about-row-label">{{ t('about.github') }}</span>
        <button class="about-link" :title="t('about.openLink', { url: state.about.githubUrl })" @click="manage('open-github')">{{ state.about.githubUrl }}</button>
      </div>
    </div>
    <div class="settings-card">
      <h2>{{ t('about.updateSection') }}</h2>
      <p role="status">{{ statusText }}</p>
      <div v-if="state.about.status === 'downloading'" class="about-progress" role="progressbar"
        :aria-valuenow="state.about.progress" aria-valuemin="0" aria-valuemax="100" :aria-label="t('about.progress', { progress: state.about.progress })">
        <span :style="{ width: state.about.progress + '%' }"></span>
      </div>
      <div class="about-update-actions">
        <button class="settings-link about-check" type="button" :disabled="checkDisabled" @click="manage('check')">{{ t('about.check') }}</button>
        <button v-if="state.about.status === 'available' && state.about.canInstall" class="about-action primary" type="button"
          :title="t('about.download')" :aria-label="t('about.download')" @click="manage('download')">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>
          </svg>
        </button>
        <button v-if="state.about.status === 'ready'" class="about-action primary" type="button"
          :title="t('about.install')" :aria-label="t('about.install')" @click="manage('install')">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="10"/><path d="m16 12-4-4-4 4"/><path d="M12 16V8"/>
          </svg>
        </button>
        <span v-if="state.about.status === 'downloading'" class="about-percent">{{ state.about.progress }}%</span>
        <span v-if="state.about.status === 'ready' && state.about.assetName" class="about-asset">{{ state.about.assetName }}</span>
      </div>
      <button v-if="state.about.releaseUrl && state.about.status === 'available' && !state.about.canInstall" class="about-link about-release"
        @click="manage('open-release')">{{ state.about.releaseUrl }}</button>
      <p v-if="error" class="about-error" role="alert">{{ error }}</p>
      <div class="about-auto-check">
        <p>{{ t('about.autoCheckDescription') }}</p>
        <label class="settings-option about-toggle">
          <input type="checkbox" :checked="state.about.autoCheck" :disabled="busy" @change="onAutoCheck">{{ t('about.autoCheck') }}
        </label>
      </div>
    </div>
  </div>
</template>

<style scoped>
.about-brand { display: flex; align-items: center; gap: 16px; }
.about-brand img { flex: none; object-fit: contain; }
.about-brand h2 { margin: 0 0 4px; font-size: calc(19px * var(--ui-font-scale, 1)); }
.about-brand p { margin: 0; font-size: calc(12px * var(--ui-font-scale, 1)); color: var(--muted); }
.about-update-banner { display: flex; align-items: center; gap: 12px; padding: 12px 14px; border: 1px solid color-mix(in srgb, var(--green) 45%, var(--line)); border-radius: 10px; background: color-mix(in srgb, var(--green) 10%, var(--surface)); }
.about-update-banner-icon { flex: none; width: 20px; height: 20px; fill: none; stroke: var(--green); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.about-update-banner p { flex: 1; min-width: 0; margin: 0; font-size: calc(13px * var(--ui-font-scale, 1)); color: var(--text); line-height: 1.6; }
.about-row { display: flex; align-items: center; gap: 9px; min-width: 0; }
.about-icon { flex: none; width: 16px; height: 16px; fill: none; stroke: var(--muted); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.about-row-label { flex: none; font-size: calc(13px * var(--ui-font-scale, 1)); color: var(--muted); }
.about-link { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--green); font-size: calc(13px * var(--ui-font-scale, 1)); text-align: left; }
.about-link:hover { text-decoration: underline; }
.about-release { display: block; margin-top: 10px; }
.about-progress { height: 6px; margin: 0 0 14px; border-radius: 3px; background: var(--field); overflow: hidden; }
.about-progress span { display: block; height: 100%; border-radius: 3px; background: var(--green); transition: width .2s ease; }
.about-update-actions { display: flex; align-items: center; gap: 9px; min-width: 0; }
.about-action { flex: none; display: grid; place-items: center; width: 34px; height: 34px; border-radius: 8px; background: var(--subtle); color: var(--green); }
.about-action.primary { background: var(--primary); color: white; }
.about-action:not(:disabled):hover { background: var(--hover); }
.about-action.primary:not(:disabled):hover { background: var(--primary-hover); }
.about-action:disabled { opacity: .38; }
.about-action svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.about-check { flex: none; display: inline-flex; align-items: center; height: 34px; padding: 0 14px; white-space: nowrap; }
.about-percent { font-size: calc(12px * var(--ui-font-scale, 1)); color: var(--muted); font-variant-numeric: tabular-nums; }
.about-asset { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: calc(12px * var(--ui-font-scale, 1)); color: var(--muted); }
.about-error { margin: 10px 0 0; font-size: calc(12px * var(--ui-font-scale, 1)); color: var(--danger); }
.about-auto-check { margin-top: 18px; padding-top: 16px; border-top: 1px solid var(--line); }
.about-auto-check p { margin: 0 0 12px; font-size: calc(12px * var(--ui-font-scale, 1)); color: var(--muted); line-height: 1.8; }
.about-toggle { margin-top: 0; }
</style>
