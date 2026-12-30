<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { act, state } from '../../store/browser';
import { bridge, type AISettings } from '../../api/bridge';
import providers from '../../../shared/ai-providers.json';
import { shortcutLabel } from '../../utils/platform';

const panelOpen = computed(() => state.panel === 'ai');
const form = reactive<AISettings>({ provider: providers[0].id, protocol: providers[0].protocol, endpoint: providers[0].endpoint, model: providers[0].model, key: '' });
const formRef = ref<HTMLFormElement>();
const keyVisible = ref(false);
const busy = ref('');
const ready = ref(false);
const status = ref('');
const statusKind = ref('');
const endpointHint = computed(() => form.protocol === 'gemini'
  ? '填写 API 基础地址，例如 https://generativelanguage.googleapis.com/v1beta。请求时自动追加模型路径。'
  : '填写完整请求地址，包含 /chat/completions、/messages 或 /api/chat。');
let revision = 0;

function clearStatus(): void {
  if (busy.value) return;
  status.value = '';
  statusKind.value = '';
}

function chooseProvider(): void {
  const preset = providers.find(item => item.id === form.provider)!;
  Object.assign(form, { protocol: preset.protocol, endpoint: preset.endpoint, model: preset.model, key: '' });
  keyVisible.value = false;
  status.value = '';
  statusKind.value = '';
}

function editEndpoint(): void {
  if (form.key) {
    form.key = '';
    status.value = '地址已修改，请重新填写对应的 API Key。';
    statusKind.value = '';
  }
}

watch(() => [state.panel, state.translationStatus] as const, async () => {
  const request = ++revision;
  keyVisible.value = false;
  status.value = '';
  statusKind.value = '';
  ready.value = false;
  Object.assign(form, { provider: providers[0].id, protocol: providers[0].protocol, endpoint: providers[0].endpoint, model: providers[0].model, key: '' });
  busy.value = '';
  if (!panelOpen.value) return;
  busy.value = 'read';
  try {
    const result = await bridge.manageAI('read');
    if (request !== revision) return;
    if (result.error) {
      status.value = result.error;
      statusKind.value = 'error';
      return;
    }
    if (result.settings) Object.assign(form, result.settings);
    ready.value = true;
  } catch {
    if (request === revision) {
      status.value = '无法读取 AI 设置，请重新打开设置页面。';
      statusKind.value = 'error';
    }
  } finally {
    if (request === revision) busy.value = '';
  }
}, { immediate: true });

async function perform(action: 'save' | 'test'): Promise<void> {
  if (busy.value || !ready.value || !formRef.value?.reportValidity()) return;
  const request = revision;
  busy.value = action;
  status.value = action === 'test' ? '正在验证 API Key 与模型访问权限…' : '正在保存设置…';
  statusKind.value = 'pending';
  try {
    const result = await bridge.manageAI(action, { ...form });
    if (request !== revision) return;
    statusKind.value = result.error ? 'error' : 'success';
    status.value = result.error || (action === 'test' ? '连接成功，API Key 和模型可用。测试配置尚未保存。' : 'AI 设置已保存，翻译将使用此模型。');
  } catch {
    if (request === revision) {
      status.value = '操作失败，请重试。';
      statusKind.value = 'error';
    }
  } finally {
    if (request === revision) busy.value = '';
  }
}
</script>

<template>
  <section id="ai-panel" :hidden="!panelOpen">
    <div class="page-shell">
    <div class="downloads-heading">
      <h1>AI</h1>
      <button id="dismiss-ai" class="icon" :title="'关闭 AI 设置 (' + shortcutLabel('Ctrl+Shift+A') + ')'" aria-label="关闭 AI 设置" aria-keyshortcuts="Control+Shift+A Meta+Shift+A" @click="act('ai')">
        <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
      </button>
    </div>
    <p class="translation-intro">统一管理模型接入，供浏览器的 AI 功能使用。</p>
    <form id="ai-form" ref="formRef" @submit.prevent="perform('save')" @input.capture="clearStatus" @change.capture="clearStatus">
      <fieldset class="translation-card ai-connection" :disabled="!ready || Boolean(busy)">
        <div class="ai-card-heading">
          <span class="ai-symbol" aria-hidden="true"><svg class="lucide-icon" viewBox="0 0 24 24"><path d="M12 3v3m0 12v3M3 12h3m12 0h3M6 6l2 2m8 8 2 2M6 18l2-2M16 8l2-2"/><rect x="8" y="8" width="8" height="8" rx="2"/></svg></span>
          <div><h2>模型接入</h2><p>选择提供商，填写接口和访问凭据</p></div>
        </div>
        <div class="translation-fields">
          <label>模型提供商<select id="ai-provider" v-model="form.provider" name="provider" @change="chooseProvider">
            <option v-for="provider in providers" :key="provider.id" :value="provider.id">{{ provider.name }}</option>
          </select></label>
          <label>接口协议<select id="ai-protocol" v-model="form.protocol" name="protocol">
            <option value="openai">OpenAI 兼容</option><option value="anthropic">Anthropic Messages</option>
            <option value="gemini">Google Gemini</option><option value="ollama">Ollama</option>
          </select></label>
        </div>
        <label>API 地址<input id="ai-endpoint" v-model="form.endpoint" name="endpoint" type="url" required maxlength="4096" spellcheck="false" aria-describedby="ai-endpoint-hint" @input="editEndpoint"></label>
        <p id="ai-endpoint-hint" class="ai-field-hint">{{ endpointHint }}</p>
        <label>模型名称<input id="ai-model" v-model="form.model" name="model" required maxlength="256" spellcheck="false" placeholder="填写提供商支持的模型 ID"></label>
        <div class="translation-key-field">
          <label for="ai-key">API Key</label>
          <div class="translation-key-input">
            <input id="ai-key" v-model="form.key" name="key" :type="keyVisible ? 'text' : 'password'" maxlength="8192" autocomplete="off" spellcheck="false" placeholder="本机服务可留空">
            <button id="ai-key-visibility" type="button" :aria-label="keyVisible ? '隐藏 API Key' : '显示 API Key'" :aria-pressed="keyVisible" aria-controls="ai-key" @click="keyVisible = !keyVisible">{{ keyVisible ? '隐藏' : '显示' }}</button>
          </div>
        </div>
        <p class="ai-field-hint">模型名称与地址均可修改。切换提供商将清空密钥。</p>
      </fieldset>
      <div class="translation-footer">
        <p>API Key 经系统加密保存在本机。测试会发送少量文本请求，可能产生调用费用。</p>
        <div class="translation-actions">
          <button id="ai-test" type="button" :disabled="!ready || Boolean(busy)" @click="perform('test')">{{ busy === 'test' ? '测试中…' : '测试 API Key' }}</button>
          <button id="ai-save" :disabled="!ready || Boolean(busy)">{{ busy === 'save' ? '保存中…' : '保存设置' }}</button>
        </div>
      </div>
      <p v-if="status" id="ai-status" role="status" :data-state="statusKind">{{ status }}</p>
    </form>
    <div class="settings-card ai-features">
      <div><h2>翻译</h2><p>使用已保存的模型翻译网页文字，设置目标语言与译文配色。</p></div>
      <button class="settings-link" @click="act('translation')">翻译设置 <span aria-hidden="true">→</span></button>
    </div>
    </div>
  </section>
</template>
