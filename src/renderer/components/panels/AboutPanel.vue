<script setup lang="ts">
import { computed, ref } from 'vue';
import { act, state } from '../../store/browser';
import { t } from '../../i18n';
import { bridge } from '../../api/bridge';
import petrelIcon from '../../../../assets/branding/petrel-icon-160.png';

const panelOpen = computed(() => state.panel === 'about');
const busy = computed(() => ['checking', 'downloading', 'installing'].includes(state.about.status));
const checkDisabled = computed(() => busy.value || state.about.status === 'ready');
const statusText = computed(() => state.about.message || (state.about.status === 'idle' ? t('about.statusIdle') : ''));
const error = ref('');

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
</script>

<template>
  <section id="about-panel" :hidden="!panelOpen">
    <div class="page-shell">
      <div class="downloads-heading">
        <h1>{{ t('about.title') }}</h1>
        <button class="icon" :aria-label="t('about.close')" @click="act('about')">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
        </button>
      </div>
      <div class="settings-card about-brand">
        <img :src="petrelIcon" width="52" height="52" alt="" draggable="false">
        <div>
          <h2>Petrel</h2>
          <p>{{ t('about.subtitle') }}</p>
        </div>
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
          <button class="about-action" type="button" :title="t('about.check')" :aria-label="t('about.check')" :disabled="checkDisabled" @click="manage('check')">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>
            </svg>
          </button>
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
      </div>
      <div class="settings-card">
        <h2>{{ t('about.autoCheckSection') }}</h2>
        <p>{{ t('about.autoCheckDescription') }}</p>
        <label class="settings-option about-toggle">
          <input type="checkbox" :checked="state.about.autoCheck" :disabled="busy" @change="onAutoCheck">{{ t('about.autoCheck') }}
        </label>
      </div>
    </div>
  </section>
</template>

<style scoped>
.about-brand { display: flex; align-items: center; gap: 16px; }
.about-brand img { flex: none; object-fit: contain; }
.about-brand h2 { margin: 0 0 4px; font-size: 19px; }
.about-brand p { margin: 0; font-size: 12px; color: var(--muted); }
.about-row { display: flex; align-items: center; gap: 9px; min-width: 0; }
.about-icon { flex: none; width: 16px; height: 16px; fill: none; stroke: var(--muted); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.about-row-label { flex: none; font-size: 13px; color: var(--muted); }
.about-link { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--green); font-size: 13px; text-align: left; }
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
.about-percent { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
.about-asset { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--muted); }
.about-error { margin: 10px 0 0; font-size: 12px; color: var(--danger); }
.about-toggle { margin-top: 12px; }
</style>
