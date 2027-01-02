<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { bridge, type AgentSkill, type AgentState } from '../../api/bridge';
import ConfirmDialog from '../ConfirmDialog.vue';
import { t } from '../../i18n';

const props = withDefaults(defineProps<{ active: boolean; idPrefix?: string }>(), {
  idPrefix: 'ai-',
});

interface SkillFormState {
  id: string;
  name: string;
  description: string;
  sites: string;
  instructions: string;
  enabled: boolean;
}

const skills = ref<AgentSkill[]>([]);
const loading = ref(false);
const loadError = ref('');
const actionError = ref('');
const busy = ref(false);
const form = ref<SkillFormState | null>(null);
const formError = ref('');
const pendingDelete = ref<AgentSkill | null>(null);

let revision = 0;
let unsubscribeAgent: (() => void) | undefined;

const ids = computed(() => {
  const prefix = props.idPrefix;
  return {
    name: prefix + 'skill-name',
    sites: prefix + 'skill-sites',
    description: prefix + 'skill-description',
    instructions: prefix + 'skill-instructions',
    enabled: prefix + 'skill-enabled',
  };
});

const deleteDialog = computed(() => {
  const skill = pendingDelete.value;
  if (!skill) return null;
  return {
    title: t('agent.skillDeleteTitle'),
    message: t('agent.skillDeleteConfirm'),
    subject: skill.name,
    meta: skill.sites.length ? skill.sites.join(' · ') : t('agent.skillNoSites'),
    confirmLabel: t('common.confirmDelete'),
    cancelLabel: t('common.cancelDelete'),
  };
});

function applyState(state: AgentState | null | undefined): void {
  if (state && Array.isArray(state.skills)) skills.value = state.skills;
}

async function load(): Promise<void> {
  const request = ++revision;
  loading.value = true;
  loadError.value = '';
  try {
    const result = await bridge.manageAgent('state');
    if (request !== revision) return;
    if (result.error) {
      loadError.value = result.error;
      return;
    }
    applyState(result.state);
  } catch {
    if (request === revision) loadError.value = t('common.actionFailed');
  } finally {
    if (request === revision) loading.value = false;
  }
}

function editSkill(skill?: AgentSkill): void {
  actionError.value = '';
  formError.value = '';
  form.value = skill
    ? {
        id: skill.id,
        name: skill.name,
        description: skill.description,
        sites: skill.sites.join('\n'),
        instructions: skill.instructions,
        enabled: skill.enabled,
      }
    : { id: '', name: '', description: '', sites: '', instructions: '', enabled: true };
}

function cancelEdit(): void {
  form.value = null;
  formError.value = '';
}

async function saveSkillForm(): Promise<void> {
  const data = form.value;
  if (!data || busy.value) return;
  if (!data.name.trim() || !data.instructions.trim()) {
    formError.value = t('agent.skillRequired');
    return;
  }
  formError.value = '';
  busy.value = true;
  try {
    const result = await bridge.manageAgent('save-skill', {
      ...(data.id ? { id: data.id } : {}),
      name: data.name.trim(),
      description: data.description.trim(),
      sites: data.sites.split(/[\n,，]+/).map(item => item.trim()).filter(Boolean),
      instructions: data.instructions.trim(),
      enabled: data.enabled,
    });
    if (result.error) {
      formError.value = result.error;
      return;
    }
    applyState(result.state);
    form.value = null;
  } catch {
    formError.value = t('common.actionFailed');
  } finally {
    busy.value = false;
  }
}

async function toggleSkill(skill: AgentSkill): Promise<void> {
  if (busy.value) return;
  actionError.value = '';
  busy.value = true;
  try {
    const result = await bridge.manageAgent('save-skill', { id: skill.id, enabled: !skill.enabled });
    if (result.error) {
      actionError.value = result.error;
      return;
    }
    applyState(result.state);
  } catch {
    actionError.value = t('common.actionFailed');
  } finally {
    busy.value = false;
  }
}

function removeSkill(skill: AgentSkill): void {
  pendingDelete.value = skill;
}

async function confirmDelete(): Promise<void> {
  const skill = pendingDelete.value;
  if (!skill || busy.value) return;
  actionError.value = '';
  busy.value = true;
  try {
    const result = await bridge.manageAgent('delete-skill', skill.id);
    if (result.error) {
      actionError.value = result.error;
      return;
    }
    applyState(result.state);
    pendingDelete.value = null;
  } catch {
    actionError.value = t('common.actionFailed');
  } finally {
    busy.value = false;
  }
}

watch(() => props.active, active => {
  if (!active) return;
  actionError.value = '';
  void load();
}, { immediate: true });

onMounted(() => {
  unsubscribeAgent = bridge.onAgentState(next => {
    applyState(next);
  });
});

onBeforeUnmount(() => {
  unsubscribeAgent?.();
  revision += 1;
});
</script>

<template>
  <div class="agent-skills">
    <p v-if="loadError" class="skill-error" role="alert">{{ loadError }}</p>
    <section v-if="form" class="settings-card skill-editor" :aria-label="form.id ? t('agent.skillEdit') : t('agent.skillNew')">
      <div class="skill-card-head">
        <div>
          <h2>{{ form.id ? t('agent.skillEdit') : t('agent.skillNew') }}</h2>
        </div>
        <div class="skill-head-actions">
          <button
            type="button"
            class="icon skill-icon-btn is-primary"
            :title="t('agent.skillSave')"
            :aria-label="t('agent.skillSave')"
            :disabled="busy"
            @click="saveSkillForm"
          >
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
          </button>
          <button
            type="button"
            class="icon skill-icon-btn"
            :title="t('agent.skillCancel')"
            :aria-label="t('agent.skillCancel')"
            :disabled="busy"
            @click="cancelEdit"
          >
            <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
          </button>
        </div>
      </div>
      <div class="skill-form-grid">
        <label class="skill-field" :for="ids.name">
          <span>{{ t('agent.skillName') }}</span>
          <input :id="ids.name" v-model="form.name" maxlength="80" :placeholder="t('agent.skillNamePlaceholder')" />
        </label>
        <label class="skill-field" :for="ids.sites">
          <span>{{ t('agent.skillSites') }}</span>
          <textarea :id="ids.sites" v-model="form.sites" rows="2" :placeholder="t('agent.skillSitesPlaceholder')"></textarea>
          <small>{{ t('agent.skillSitesHint') }}</small>
        </label>
        <label class="skill-field" :for="ids.description">
          <span>{{ t('agent.skillDescription') }}</span>
          <input :id="ids.description" v-model="form.description" maxlength="400" :placeholder="t('agent.skillDescriptionPlaceholder')" />
        </label>
        <label class="skill-field" :for="ids.instructions">
          <span>{{ t('agent.skillInstructions') }}</span>
          <textarea :id="ids.instructions" v-model="form.instructions" rows="7" :placeholder="t('agent.skillInstructionsPlaceholder')"></textarea>
        </label>
        <label class="skill-check" :for="ids.enabled">
          <input :id="ids.enabled" v-model="form.enabled" type="checkbox" />
          <span>{{ t('agent.skillEnabled') }}</span>
        </label>
      </div>
      <p v-if="formError" class="skill-error" role="alert">{{ formError }}</p>
    </section>

    <section v-else class="settings-card" :aria-label="t('agent.skillsTitle')">
      <div class="skill-card-head">
        <div>
          <h2>{{ t('agent.skillsTitle') }}</h2>
          <p class="skill-card-desc">{{ t('agent.skillsDescription') }}</p>
        </div>
        <button
          type="button"
          class="icon skill-icon-btn is-primary"
          :title="t('agent.skillNew')"
          :aria-label="t('agent.skillNew')"
          :disabled="busy || loading"
          @click="editSkill()"
        >
          <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
        </button>
      </div>
      <p v-if="actionError" class="skill-error" role="alert">{{ actionError }}</p>
      <div v-if="!skills.length && !loading" class="skill-empty">
        <span class="skill-empty-icon" aria-hidden="true">
          <svg class="lucide-icon" viewBox="0 0 24 24"><path d="M15.39 4.39a1 1 0 0 0 1.68-.474 2.5 2.5 0 1 1 3.014 3.015 1 1 0 0 0-.474 1.68l1.683 1.682a2.414 2.414 0 0 1 0 3.414L19.61 15.39a1 1 0 0 1-1.68-.474 2.5 2.5 0 1 0-3.014 3.015 1 1 0 0 1 .474 1.68l-1.683 1.682a2.414 2.414 0 0 1-3.414 0L8.61 19.61a1 1 0 0 0-1.68.474 2.5 2.5 0 1 1-3.014-3.015 1 1 0 0 0 .474-1.68l-1.683-1.682a2.414 2.414 0 0 1 0-3.414L4.39 8.61a1 1 0 0 1 1.68.474 2.5 2.5 0 1 0 3.014-3.015 1 1 0 0 1-.474-1.68l1.683-1.682a2.414 2.414 0 0 1 3.414 0z"/></svg>
        </span>
        <p>{{ t('agent.skillsEmpty') }}</p>
      </div>
      <ul v-else-if="skills.length" class="skill-list">
        <li v-for="skill in skills" :key="skill.id" class="skill-item" :data-enabled="skill.enabled">
          <div class="skill-item-top">
            <button
              type="button"
              class="skill-switch"
              role="switch"
              :aria-checked="skill.enabled"
              :aria-label="t('agent.skillEnabled')"
              :title="t('agent.skillEnabled')"
              :disabled="busy"
              @click="toggleSkill(skill)"
            >
              <span class="skill-switch-dot"></span>
            </button>
            <div class="skill-title-group">
              <strong class="skill-name">{{ skill.name }}</strong>
              <span class="skill-sites">{{ skill.sites.length ? skill.sites.join(' · ') : t('agent.skillNoSites') }}</span>
            </div>
            <div class="skill-actions">
              <button type="button" class="icon skill-icon-btn" :title="t('agent.skillEdit')" :aria-label="t('agent.skillEdit')" :disabled="busy" @click="editSkill(skill)">
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
              </button>
              <button type="button" class="icon skill-icon-btn is-danger" :title="t('agent.delete')" :aria-label="t('agent.delete')" :disabled="busy" @click="removeSkill(skill)">
                <svg class="lucide-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
            </div>
          </div>
          <p v-if="skill.description" class="skill-desc">{{ skill.description }}</p>
        </li>
      </ul>
    </section>

    <ConfirmDialog
      v-if="deleteDialog"
      :title="deleteDialog.title"
      :message="deleteDialog.message"
      :subject="deleteDialog.subject"
      :meta="deleteDialog.meta"
      :confirm-label="deleteDialog.confirmLabel"
      :cancel-label="deleteDialog.cancelLabel"
      :busy="busy"
      @confirm="confirmDelete"
      @cancel="pendingDelete = null"
    />
  </div>
</template>

<style scoped>
.agent-skills { display: grid; gap: 14px; }
.skill-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; }
.skill-card-head h2 { margin: 0; }
.skill-card-desc { margin: 6px 0 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.skill-head-actions { display: flex; align-items: center; gap: 4px; flex: none; }
.icon { display: grid; place-items: center; flex: none; width: 30px; height: 30px; padding: 0; border-radius: 7px; color: var(--muted); transition: background .15s ease, color .15s ease; }
.icon .lucide-icon { width: 16px; height: 16px; stroke-width: 1.9; }
.icon:not(:disabled):hover { background: var(--hover); color: var(--text); }
.icon:disabled { opacity: .5; cursor: default; }
.skill-icon-btn.is-primary { background: var(--subtle); color: var(--green); }
.skill-icon-btn.is-primary:not(:disabled):hover { background: color-mix(in srgb, var(--green) 16%, var(--surface)); color: var(--green); }
.skill-icon-btn.is-danger:not(:disabled):hover { background: var(--danger-bg); color: var(--danger); }
.skill-error { margin: 10px 0 0; color: var(--danger); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.7; }
.skill-form-grid { display: grid; gap: 14px; margin-top: 16px; }
.skill-field { display: grid; gap: 5px; min-width: 0; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); }
.skill-field input, .skill-field textarea { width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--input); color: var(--text); font: inherit; font-size: calc(13px * var(--ui-font-scale, 1)); line-height: 1.55; }
.skill-field textarea { resize: vertical; min-height: 64px; }
.skill-field input:focus-visible, .skill-field textarea:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: 1px; }
.skill-field small { color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.5; }
.skill-check { display: inline-flex; align-items: center; gap: 8px; justify-self: start; color: var(--text); font-size: calc(13px * var(--ui-font-scale, 1)); cursor: pointer; }
.skill-check input { width: 15px; height: 15px; margin: 0; accent-color: var(--green); }
.skill-empty { display: grid; justify-items: center; gap: 10px; margin-top: 18px; padding: 26px 18px; border: 1px dashed var(--line); border-radius: 10px; background: var(--canvas); text-align: center; }
.skill-empty-icon { display: grid; place-items: center; width: 38px; height: 38px; border-radius: 10px; background: var(--subtle); color: var(--green); }
.skill-empty-icon .lucide-icon { width: 20px; height: 20px; stroke-width: 1.8; }
.skill-empty p { margin: 0; max-width: 560px; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.75; }
.skill-list { display: grid; gap: 8px; margin: 16px 0 0; padding: 0; list-style: none; }
.skill-item { display: grid; gap: 6px; min-width: 0; padding: 11px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--canvas); transition: border-color .15s ease, background .15s ease; }
.skill-item:hover { border-color: color-mix(in srgb, var(--line) 60%, var(--muted)); background: var(--surface); }
.skill-item[data-enabled="false"] { opacity: .66; }
.skill-item-top { display: flex; align-items: center; gap: 9px; min-width: 0; }
.skill-switch { position: relative; flex: none; width: 28px; height: 16px; padding: 0; border-radius: 999px; background: var(--field); transition: background .15s ease; }
.skill-switch[aria-checked="true"] { background: var(--green); }
.skill-switch:disabled { opacity: .55; }
.skill-switch:focus-visible { outline: 2px solid var(--focus-strong); outline-offset: 2px; }
.skill-switch-dot { position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px color-mix(in srgb, #000 22%, transparent); transition: transform .15s ease; }
.skill-switch[aria-checked="true"] .skill-switch-dot { transform: translateX(12px); }
.skill-title-group { display: grid; gap: 2px; flex: 1; min-width: 0; }
.skill-name { color: var(--text); font-size: calc(13px * var(--ui-font-scale, 1)); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.skill-sites { color: var(--muted); font-size: calc(11px * var(--ui-font-scale, 1)); line-height: 1.45; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.skill-actions { display: flex; align-items: center; gap: 2px; flex: none; }
.skill-desc { margin: 0 0 0 37px; color: var(--muted); font-size: calc(12px * var(--ui-font-scale, 1)); line-height: 1.65; overflow-wrap: anywhere; }
@media (max-width: 640px) {
  .skill-desc { margin-left: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .icon, .skill-item, .skill-switch, .skill-switch-dot { transition: none; }
}
</style>
