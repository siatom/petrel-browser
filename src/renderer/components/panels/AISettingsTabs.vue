<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from 'vue';
import { t } from '../../i18n';

// 设置「AI」分类与 petrel://ai 页面共用的五页签布局：
// 「模型」（模型提供商配置）、「智能体」（燕灵 Agent + 任务 Token 预算 + 性能开关）、
// 「技能」（网站操作技能管理）、「隐私与权限」（策略/类别/站点规则）与「审计日志」（筛选、刷新、导出、清空）。
// 五个重组件保持异步加载；`idPrefix` 用于同窗口同时挂载设置页与 petrel://ai 时区分元素 ID。
// 设置页右上角的「恢复默认」按钮通过 `resetToken` 通知当前激活页签恢复各自默认值。
const AISettings = defineAsyncComponent(() => import('./AISettings.vue'));
const AIAgentSettings = defineAsyncComponent(() => import('./AIAgentSettings.vue'));
const AgentSkillsSettings = defineAsyncComponent(() => import('./AgentSkillsSettings.vue'));
const AgentSecuritySettings = defineAsyncComponent(() => import('./AgentSecuritySettings.vue'));
const AgentAuditLog = defineAsyncComponent(() => import('./AgentAuditLog.vue'));

const props = withDefaults(defineProps<{ active: boolean; idPrefix?: string; resetToken?: number }>(), {
  idPrefix: 'ai-',
  resetToken: 0,
});

type AiTab = 'model' | 'agent' | 'skills' | 'security' | 'audit';
const emit = defineEmits<{ 'tab-change': [tab: AiTab] }>();
const tab = ref<AiTab>('model');
const tabs = computed<{ id: AiTab; label: string }[]>(() => [
  { id: 'model', label: t('settings.ai.tab.model') },
  { id: 'agent', label: t('settings.ai.tab.agent') },
  { id: 'skills', label: t('settings.ai.tab.skills') },
  { id: 'security', label: t('settings.category.agentSecurity') },
  { id: 'audit', label: t('settings.ai.tab.audit') },
]);

function selectTab(id: AiTab): void {
  tab.value = id;
  emit('tab-change', id);
}
</script>

<template>
  <div class="ai-settings-tabs">
    <div class="settings-subtabs" role="tablist" :aria-label="t('settings.ai.tabsLabel')">
      <button
        v-for="item in tabs"
        :key="item.id"
        type="button"
        role="tab"
        class="settings-subtab"
        :class="{ active: tab === item.id }"
        :data-ai-tab="item.id"
        :aria-selected="tab === item.id"
        :aria-controls="props.idPrefix + 'pane-' + item.id"
        @click="selectTab(item.id)"
      >{{ item.label }}</button>
    </div>
    <div v-show="tab === 'model'" :id="props.idPrefix + 'pane-model'" role="tabpanel" :aria-label="t('settings.ai.tab.model')">
      <AISettings :active="props.active && tab === 'model'" :id-prefix="props.idPrefix" :reset-token="props.resetToken" />
    </div>
    <div v-show="tab === 'agent'" :id="props.idPrefix + 'pane-agent'" role="tabpanel" :aria-label="t('settings.ai.tab.agent')">
      <AIAgentSettings :active="props.active && tab === 'agent'" :id-prefix="props.idPrefix" :reset-token="props.resetToken" />
    </div>
    <div v-show="tab === 'skills'" :id="props.idPrefix + 'pane-skills'" role="tabpanel" :aria-label="t('settings.ai.tab.skills')">
      <AgentSkillsSettings :active="props.active && tab === 'skills'" :id-prefix="props.idPrefix" />
    </div>
    <div v-show="tab === 'security'" :id="props.idPrefix + 'pane-security'" role="tabpanel" :aria-label="t('settings.category.agentSecurity')">
      <AgentSecuritySettings :active="props.active && tab === 'security'" :id-prefix="props.idPrefix" :reset-token="props.resetToken" />
    </div>
    <div v-show="tab === 'audit'" :id="props.idPrefix + 'pane-audit'" role="tabpanel" :aria-label="t('settings.ai.tab.audit')">
      <AgentAuditLog :active="props.active && tab === 'audit'" :id-prefix="props.idPrefix" />
    </div>
  </div>
</template>
