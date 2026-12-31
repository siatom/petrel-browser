<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { act, state } from '../../store/browser';
import { t } from '../../i18n';
import type { SecurityDnsMode, SecurityDnsProvider } from '../../api/bridge';

const props = defineProps<{ active: boolean }>();
const sec = computed(() => state.security);

// 进入安全分类时刷新加密存储可用性与已保存密码数量。
watch([() => state.panel === 'settings', () => props.active], ([open, active]) => {
  if (!open || !active) return;
  act('security-refresh');
}, { immediate: true });

type SwitchKey = 'httpsFirst' | 'sendDnt' | 'blockThirdPartyCookies' | 'clearOnExit' | 'passwordAutofill' | 'passwordSavePrompt';
type ClearItemKey = 'clearCacheOnExit' | 'clearCookiesOnExit' | 'clearHistoryOnExit';

const dnsModes = computed<{ value: SecurityDnsMode; label: string }[]>(() => [
  { value: 'off', label: t('security.dns.mode.off') },
  { value: 'automatic', label: t('security.dns.mode.automatic') },
  { value: 'secure', label: t('security.dns.mode.secure') },
]);

const providers = computed<{ value: SecurityDnsProvider; label: string }[]>(() => [
  { value: 'cloudflare', label: 'Cloudflare' },
  { value: 'google', label: 'Google' },
  { value: 'quad9', label: 'Quad9' },
  { value: 'alidns', label: 'AliDNS' },
  { value: 'dnspod', label: 'DNSPod' },
  { value: 'custom', label: t('security.dns.provider.custom') },
]);

const customDraft = ref(sec.value.dnsCustomUrl);
const customEditing = ref(sec.value.dnsProvider === 'custom');
watch(() => sec.value.dnsCustomUrl, value => { customDraft.value = value; });
watch(() => sec.value.dnsProvider, value => { if (value !== 'custom') customEditing.value = false; });
const providerValue = computed(() => (customEditing.value ? 'custom' : sec.value.dnsProvider));

const overview = computed(() => [
  { key: 'https', label: t('security.overview.https'), on: sec.value.httpsFirst, value: sec.value.httpsFirst ? t('security.overview.enabled') : t('security.overview.disabled') },
  { key: 'dns', label: t('security.overview.dns'), on: sec.value.dnsMode !== 'off', value: t('security.dns.mode.' + sec.value.dnsMode) },
  { key: 'tracking', label: t('security.overview.tracking'), on: sec.value.sendDnt, value: sec.value.sendDnt ? t('security.overview.enabled') : t('security.overview.disabled') },
  { key: 'cookies', label: t('security.overview.thirdParty'), on: sec.value.blockThirdPartyCookies, value: sec.value.blockThirdPartyCookies ? t('security.overview.thirdPartyBlocked') : t('security.overview.thirdPartyAllowed') },
  { key: 'adblock', label: t('security.overview.adblock'), on: state.adblock.enabled, value: state.adblock.enabled ? t('security.overview.enabled') : t('security.overview.disabled') },
  { key: 'permissions', label: t('security.overview.permissions'), on: true, value: t('security.overview.permissionsBlocked') },
]);

const builtin = computed(() => [
  {
    key: 'permissions',
    paths: ['M12 22s8-4 8-10V5l-7-3-7 3v7c0 6 7 10 7 10z', 'm9 12 2 2 4-4'],
    title: t('security.builtin.permissions'),
    hint: t('security.builtin.permissionsHint'),
  },
  {
    key: 'sandbox',
    paths: ['M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z', 'm3.3 7 8.7 5 8.7-5', 'M12 22V12'],
    title: t('security.builtin.sandbox'),
    hint: t('security.builtin.sandboxHint'),
  },
  {
    key: 'navigation',
    paths: ['M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71', 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'],
    title: t('security.builtin.navigation'),
    hint: t('security.builtin.navigationHint'),
  },
]);

function toggle(key: SwitchKey, event: Event): void {
  act('security-set', { [key]: (event.target as HTMLInputElement).checked });
}

function toggleClearItem(key: ClearItemKey, event: Event): void {
  act('security-set', { [key]: (event.target as HTMLInputElement).checked });
}

function setDnsMode(mode: SecurityDnsMode): void {
  act('security-set', { dnsMode: mode });
}

function onProviderChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value as SecurityDnsProvider;
  if (value === 'custom') {
    customEditing.value = true;
    return;
  }
  customEditing.value = false;
  act('security-set', { dnsProvider: value });
}

function updateCustomDraft(event: Event): void {
  customDraft.value = (event.target as HTMLInputElement).value;
}

function applyCustomDns(): void {
  act('security-set', { dnsProvider: 'custom', dnsCustomUrl: customDraft.value });
}

function resetSecurity(): void {
  customEditing.value = false;
  act('security-reset');
}

function clearNow(): void {
  act('security-clear-data');
}
</script>

<template>
  <div id="settings-section-security" class="settings-section" role="tabpanel" :aria-label="t('settings.category.security')">
    <div class="settings-card">
      <div class="security-card-head">
        <h2>{{ t('security.overview.section') }}</h2>
        <button
          type="button"
          class="icon security-reset"
          :title="t('security.overview.reset')"
          :aria-label="t('security.overview.reset')"
          @click="resetSecurity"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
            <path d="M3 3v5h5"/>
          </svg>
        </button>
      </div>
      <p>{{ t('security.overview.description') }}</p>
      <div class="security-overview" role="list" :aria-label="t('security.overview.section')">
        <div
          v-for="item in overview"
          :key="item.key"
          class="security-overview-item"
          :class="{ 'is-on': item.on }"
          role="listitem"
        >
          <span class="security-dot" aria-hidden="true"></span>
          <span class="security-overview-label">{{ item.label }}</span>
          <span class="security-overview-value">{{ item.value }}</span>
        </div>
      </div>
    </div>

    <div class="settings-card">
      <h2>{{ t('security.https.section') }}</h2>
      <p>{{ t('security.https.description') }}</p>
      <label class="settings-switch">
        <input type="checkbox" :checked="sec.httpsFirst" @change="toggle('httpsFirst', $event)">
        <span class="settings-switch-text">
          <strong>{{ t('security.https.enable') }}</strong>
          <span>{{ t('security.https.enableHint') }}</span>
        </span>
      </label>
    </div>

    <div class="settings-card">
      <h2>{{ t('security.dns.section') }}</h2>
      <p>{{ t('security.dns.description') }}</p>
      <div class="settings-options" role="radiogroup" :aria-label="t('security.dns.modeLabel')">
        <label v-for="mode in dnsModes" :key="mode.value" class="settings-option">
          <input
            type="radio"
            name="security-dns-mode"
            :value="mode.value"
            :checked="sec.dnsMode === mode.value"
            @change="setDnsMode(mode.value)"
          >
          {{ mode.label }}
        </label>
      </div>
      <div class="security-dns-config" :class="{ 'is-disabled': sec.dnsMode === 'off' }">
        <label class="security-field">
          <span>{{ t('security.dns.provider') }}</span>
          <select :value="providerValue" :disabled="sec.dnsMode === 'off'" @change="onProviderChange">
            <option v-for="provider in providers" :key="provider.value" :value="provider.value">{{ provider.label }}</option>
          </select>
        </label>
        <label v-if="customEditing" class="security-field">
          <span>{{ t('security.dns.customLabel') }}</span>
          <span class="security-input-row">
            <input
              type="url"
              :value="customDraft"
              :placeholder="t('security.dns.customPlaceholder')"
              :disabled="sec.dnsMode === 'off'"
              autocomplete="off"
              spellcheck="false"
              @input="updateCustomDraft"
            >
            <button
              type="button"
              class="icon security-apply"
              :title="t('security.dns.apply')"
              :aria-label="t('security.dns.apply')"
              :disabled="sec.dnsMode === 'off' || !customDraft.trim()"
              @click="applyCustomDns"
            >
              <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="12" r="10"/>
                <path d="m9 12 2 2 4-4"/>
              </svg>
            </button>
          </span>
        </label>
        <p class="security-hint">{{ t('security.dns.hint') }}</p>
      </div>
      <p v-if="sec.message" class="settings-meta security-message" role="alert">{{ sec.message }}</p>
    </div>

    <div class="settings-card">
      <h2>{{ t('security.tracking.section') }}</h2>
      <p>{{ t('security.tracking.description') }}</p>
      <div class="security-switch-list">
        <label class="settings-switch">
          <input type="checkbox" :checked="sec.sendDnt" @change="toggle('sendDnt', $event)">
          <span class="settings-switch-text">
            <strong>{{ t('security.tracking.dnt') }}</strong>
            <span>{{ t('security.tracking.dntHint') }}</span>
          </span>
        </label>
        <label class="settings-switch">
          <input type="checkbox" :checked="sec.blockThirdPartyCookies" @change="toggle('blockThirdPartyCookies', $event)">
          <span class="settings-switch-text">
            <strong>{{ t('security.tracking.thirdParty') }}</strong>
            <span>{{ t('security.tracking.thirdPartyHint') }}</span>
          </span>
        </label>
      </div>
    </div>

    <div class="settings-card">
      <h2>{{ t('security.data.section') }}</h2>
      <p>{{ t('security.data.description') }}</p>
      <div class="security-status-row">
        <div class="security-status-info">
          <span class="download-setting-label">{{ t('security.data.encryption') }}</span>
          <span class="download-setting-hint">{{ sec.encryptionAvailable ? t('security.data.encryptionOn', { count: sec.savedPasswords }) : t('security.data.encryptionOff') }}</span>
        </div>
        <span class="security-badge" :class="{ 'is-on': sec.encryptionAvailable }">{{ sec.encryptionAvailable ? t('security.data.encryptionAvailable') : t('security.data.encryptionUnavailable') }}</span>
      </div>
      <div class="security-status-row">
        <div class="security-status-info">
          <span class="download-setting-label">{{ t('security.data.clearNow') }}</span>
          <span class="download-setting-hint">{{ t('security.data.clearNowHint') }}</span>
        </div>
        <div class="download-setting-actions">
          <button
            type="button"
            class="icon security-action"
            :title="t('security.data.clearNow')"
            :aria-label="t('security.data.clearNow')"
            @click="clearNow"
          >
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 6h18"/>
              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/>
              <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
              <path d="M10 11v6"/>
              <path d="M14 11v6"/>
            </svg>
          </button>
        </div>
      </div>
      <div class="security-exit-clear">
        <label class="settings-switch">
          <input type="checkbox" :checked="sec.clearOnExit" @change="toggle('clearOnExit', $event)">
          <span class="settings-switch-text">
            <strong>{{ t('security.data.clearOnExit') }}</strong>
            <span>{{ t('security.data.clearOnExitHint') }}</span>
          </span>
        </label>
        <div class="settings-options security-exit-options" :class="{ 'is-disabled': !sec.clearOnExit }" role="group" :aria-label="t('security.data.clearOnExit')">
          <label class="settings-option">
            <input type="checkbox" :checked="sec.clearCacheOnExit" :disabled="!sec.clearOnExit" @change="toggleClearItem('clearCacheOnExit', $event)">
            {{ t('security.data.item.cache') }}
          </label>
          <label class="settings-option">
            <input type="checkbox" :checked="sec.clearCookiesOnExit" :disabled="!sec.clearOnExit" @change="toggleClearItem('clearCookiesOnExit', $event)">
            {{ t('security.data.item.cookies') }}
          </label>
          <label class="settings-option">
            <input type="checkbox" :checked="sec.clearHistoryOnExit" :disabled="!sec.clearOnExit" @change="toggleClearItem('clearHistoryOnExit', $event)">
            {{ t('security.data.item.history') }}
          </label>
        </div>
      </div>
    </div>

    <div class="settings-card">
      <h2>{{ t('security.password.section') }}</h2>
      <p>{{ t('security.password.description') }}</p>
      <div class="security-switch-list">
        <label class="settings-switch">
          <input type="checkbox" :checked="sec.passwordAutofill" @change="toggle('passwordAutofill', $event)">
          <span class="settings-switch-text">
            <strong>{{ t('security.password.autofill') }}</strong>
            <span>{{ t('security.password.autofillHint') }}</span>
          </span>
        </label>
        <label class="settings-switch">
          <input type="checkbox" :checked="sec.passwordSavePrompt" @change="toggle('passwordSavePrompt', $event)">
          <span class="settings-switch-text">
            <strong>{{ t('security.password.savePrompt') }}</strong>
            <span>{{ t('security.password.savePromptHint') }}</span>
          </span>
        </label>
      </div>
    </div>

    <div class="settings-card">
      <h2>{{ t('security.builtin.section') }}</h2>
      <p>{{ t('security.builtin.description') }}</p>
      <div class="security-builtin-list" role="list">
        <div v-for="item in builtin" :key="item.key" class="security-builtin-item" role="listitem">
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path v-for="(path, index) in item.paths" :key="index" :d="path"/>
          </svg>
          <div class="security-builtin-text">
            <strong>{{ item.title }}</strong>
            <span>{{ item.hint }}</span>
          </div>
          <span class="security-badge is-on">{{ t('security.builtin.active') }}</span>
        </div>
      </div>
    </div>
  </div>
</template>
