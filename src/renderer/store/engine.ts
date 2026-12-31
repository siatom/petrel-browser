import { computed, reactive, ref, watch } from 'vue';
import { state } from './browser';
import google from '../../../assets/engines/google.ico';
import bing from '../../../assets/engines/bing.png';
import chatgpt from '../../../assets/engines/chatgpt.png';
import deepseek from '../../../assets/engines/deepseek.ico';
import doubao from '../../../assets/engines/doubao.png';
import searchIcon from '../../../assets/engines/search.svg';
import aiIcon from '../../../assets/engines/ai.svg';
import { t } from '../i18n';

export type EngineKind = 'search' | 'ai';

export interface EngineDefinition {
  id: string;
  name: string;
  kind: EngineKind;
  template: string;
  icon: string;
}

export interface EngineInput {
  name: string;
  kind: EngineKind;
  template: string;
}

export const defaultGoogleTemplate = 'https://www.google.com/search?q={query}';
const kindKeys: Record<EngineKind, string> = { search: 'engine.kind.search', ai: 'engine.kind.ai' };
const builtins: EngineDefinition[] = [
  { id: 'google', name: 'Google', kind: 'search', template: defaultGoogleTemplate, icon: google },
  { id: 'bing', name: 'Bing', kind: 'search', template: 'https://www.bing.com/search?q={query}', icon: bing },
  { id: 'chatgpt', name: 'ChatGPT', kind: 'ai', template: 'https://chatgpt.com/?q={query}', icon: chatgpt },
  { id: 'deepseek', name: 'DeepSeek', kind: 'ai', template: 'https://chat.deepseek.com/?autosend=1&q={query}', icon: deepseek },
  { id: 'doubao', name: '豆包', kind: 'ai', template: 'https://www.doubao.com/chat/', icon: doubao },
];
const builtinById = new Map(builtins.map(engine => [engine.id, engine]));
const builtinNameKeys: Record<string, string> = { doubao: 'engine.name.doubao' };
const storageKey = 'petrel.enginePreferences';

export function engineDisplayName(engine: { id: string; name: string }): string {
  const key = builtinNameKeys[engine.id];
  if (!key) return engine.name;
  const builtin = builtinById.get(engine.id);
  if (builtin && engine.name !== builtin.name) return engine.name;
  const label = t(key);
  return label === key ? engine.name : label;
}
const message = ref('');

interface EnginePreferences {
  primary: string;
  order: string[];
  hidden: string[];
  engines: EngineDefinition[];
}

function defaults(): EnginePreferences {
  return {
    primary: 'google',
    order: builtins.map(engine => engine.id),
    hidden: [],
    engines: builtins.map(engine => ({ ...engine })),
  };
}

function isEngineKind(value: unknown): value is EngineKind {
  return value === 'search' || value === 'ai';
}

function sanitizeEngine(value: unknown): EngineDefinition | null {
  if (!value || typeof value !== 'object') return null;
  const entry = value as Record<string, unknown>;
  if (typeof entry.id !== 'string' || !entry.id || typeof entry.name !== 'string' || !entry.name.trim() ||
    !isEngineKind(entry.kind) || typeof entry.template !== 'string') return null;
  const builtin = builtinById.get(entry.id);
  return {
    id: entry.id,
    name: entry.name.trim(),
    kind: entry.kind,
    template: entry.template,
    icon: builtin?.icon ?? (entry.kind === 'ai' ? aiIcon : searchIcon),
  };
}

function readPreferences(): EnginePreferences {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (!saved) return defaults();
    if (Array.isArray(saved.engines)) {
      const engines: EngineDefinition[] = (saved.engines as unknown[]).map(sanitizeEngine)
        .filter((engine): engine is EngineDefinition => engine !== null);
      for (const builtin of builtins) {
        if (!engines.some(engine => engine.id === builtin.id)) engines.push({ ...builtin });
      }
      const ids = engines.map(engine => engine.id);
      const primary = ids.includes(saved.primary) ? saved.primary as string : 'google';
      const order = Array.isArray(saved.order) ? saved.order.filter((id: string) => ids.includes(id)) : [];
      const hidden = Array.isArray(saved.hidden) ? saved.hidden.filter((id: string) => ids.includes(id) && id !== primary) : [];
      return { primary, order: [...new Set<string>([...order, ...ids])], hidden: [...new Set<string>(hidden)], engines };
    }
    const initial = defaults();
    const nameToId = new Map(initial.engines.map(engine => [engine.name, engine.id]));
    const primary = nameToId.get(saved.primary) ?? 'google';
    const order = Array.isArray(saved.order)
      ? saved.order.map((name: string) => nameToId.get(name)).filter((id: string | undefined): id is string => Boolean(id)) : [];
    const hidden = Array.isArray(saved.hidden)
      ? saved.hidden.map((name: string) => nameToId.get(name)).filter((id: string | undefined): id is string => Boolean(id) && id !== primary) : [];
    return { ...initial, primary, order: [...new Set<string>([...order, ...initial.order])], hidden: [...new Set<string>(hidden)] };
  } catch {
    message.value = t('engine.error.read');
    return defaults();
  }
}

export const preferences = reactive<EnginePreferences>(readPreferences());
export const engineMessage = message;
const selections = reactive(new Map<number, string>());
watch(() => state.tabs, tabs => {
  for (const id of selections.keys()) {
    if (!tabs.some(tab => tab.id === id)) selections.delete(id);
  }
});

export const activeEngine = computed<EngineDefinition>(() => {
  const id = selections.get(state.active) ?? preferences.primary;
  return preferences.engines.find(engine => engine.id === id)
    ?? preferences.engines.find(engine => engine.id === preferences.primary)
    ?? preferences.engines[0];
});

export const engineSpec = computed(() => ({
  id: activeEngine.value.id,
  name: activeEngine.value.name,
  kind: activeEngine.value.kind,
  template: activeEngine.value.template,
}));

export function engineSpecOf(engine: EngineDefinition) {
  return { id: engine.id, name: engine.name, kind: engine.kind, template: engine.template };
}

export const engine = computed({
  get: () => activeEngine.value.id,
  set: (id: string) => {
    const target = preferences.engines.find(engine => engine.id === id);
    if (target) selections.set(state.active, target.id);
  },
});
export const isChat = computed(() => activeEngine.value.kind === 'ai');
export const placeholder = computed(() => (isChat.value
  ? t('engine.placeholderChat', { engine: engineDisplayName(activeEngine.value) })
  : t('engine.placeholderSearch', { engine: engineDisplayName(activeEngine.value) })));

export const orderedGroups = computed(() => (Object.keys(kindKeys) as EngineKind[]).map(kind => ({
  label: t(kindKeys[kind]),
  kind,
  items: preferences.order
    .map(id => preferences.engines.find(engine => engine.id === id))
    .filter((engine): engine is EngineDefinition => Boolean(engine && engine.kind === kind)),
})));
export const groups = computed(() => orderedGroups.value.map(({ label, items }) => ({
  label, items: items.filter(engine => !preferences.hidden.includes(engine.id)),
})).filter(group => group.items.length));

watch(preferences, () => {
  for (const [id, engineId] of selections) {
    if (preferences.hidden.includes(engineId)) selections.delete(id);
  }
  try {
    localStorage.setItem(storageKey, JSON.stringify(preferences));
    message.value = '';
  } catch {
    message.value = t('engine.error.save');
  }
});

function validateInput(input: EngineInput, id?: string): string {
  const name = input.name.trim();
  if (!name) return t('engine.error.nameRequired');
  if (name.length > 64) return t('engine.error.nameTooLong');
  if (preferences.engines.some(engine => engine.id !== id && engine.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    return t('engine.error.duplicate');
  }
  const template = input.template.trim();
  if (!/^https?:\/\//i.test(template)) return t('engine.error.invalidTemplate');
  if (id !== 'doubao' && !template.includes('{query}')) return t('engine.error.missingQuery');
  try {
    const url = new URL(template.replaceAll('{query}', 'test'));
    if (!['http:', 'https:'].includes(url.protocol)) return t('engine.error.invalidTemplate');
  } catch {
    return t('engine.error.invalidTemplateFormat');
  }
  return '';
}

function newId(): string {
  let id = 'custom-' + Date.now().toString(36);
  let suffix = 1;
  while (preferences.engines.some(engine => engine.id === id)) {
    id = 'custom-' + Date.now().toString(36) + '-' + suffix++;
  }
  return id;
}

export function addEngine(input: EngineInput): boolean {
  const error = validateInput(input);
  if (error) {
    message.value = error;
    return false;
  }
  const id = newId();
  const engine: EngineDefinition = {
    id,
    name: input.name.trim(),
    kind: input.kind,
    template: input.template.trim(),
    icon: input.kind === 'ai' ? aiIcon : searchIcon,
  };
  preferences.engines.push(engine);
  preferences.order.push(id);
  return true;
}

export function updateEngine(id: string, input: EngineInput): boolean {
  const engine = preferences.engines.find(entry => entry.id === id);
  if (!engine) return false;
  const error = validateInput(input, id);
  if (error) {
    message.value = error;
    return false;
  }
  engine.name = input.name.trim();
  engine.kind = input.kind;
  engine.template = input.template.trim();
  engine.icon = builtinById.get(id)?.icon ?? (input.kind === 'ai' ? aiIcon : searchIcon);
  return true;
}

export function moveEngine(source: string, target: string, position: 'before' | 'after') {
  if (source === target) return;
  const sourceEngine = preferences.engines.find(engine => engine.id === source);
  const targetEngine = preferences.engines.find(engine => engine.id === target);
  if (!sourceEngine || !targetEngine || sourceEngine.kind !== targetEngine.kind) return;
  const order = preferences.order;
  const from = order.indexOf(source);
  if (from < 0) return;
  order.splice(from, 1);
  const to = order.indexOf(target);
  order.splice(position === 'before' ? to : to + 1, 0, source);
}

export function resetEngines() {
  selections.clear();
  Object.assign(preferences, defaults());
}
