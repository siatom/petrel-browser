import { computed, reactive, ref, watch } from 'vue';
import { state } from './browser';
import google from '../../../assets/engines/google.ico';
import bing from '../../../assets/engines/bing.png';
import chatgpt from '../../../assets/engines/chatgpt.png';
import deepseek from '../../../assets/engines/deepseek.ico';
import doubao from '../../../assets/engines/doubao.png';

export const icons: Record<string, string> = { Google: google, Bing: bing, ChatGPT: chatgpt, DeepSeek: deepseek, 豆包: doubao };
const catalog = { 搜索引擎: ['Google', 'Bing'], 'AI 引擎': ['ChatGPT', 'DeepSeek', '豆包'] };
const storageKey = 'petrel.enginePreferences';
const names = Object.values(catalog).flat();
const defaults = () => ({ primary: 'Google', order: [...names], hidden: [] as string[] });
const message = ref('');

function readPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (!saved) return defaults();
    const primary = names.includes(saved.primary) ? saved.primary as string : 'Google';
    const order = Array.isArray(saved.order) ? saved.order.filter((name: string) => names.includes(name)) : [];
    const hidden = names.filter(name => name !== primary && Array.isArray(saved.hidden) && saved.hidden.includes(name));
    return { primary, order: [...new Set<string>([...order, ...names])], hidden };
  } catch {
    message.value = '读取搜索与AI引擎设置失败，已使用初始设置。';
    return defaults();
  }
}

export const preferences = reactive(readPreferences());
export const engineMessage = message;
const selections = reactive(new Map<number, string>());
watch(() => state.tabs, tabs => {
  for (const id of selections.keys()) {
    if (!tabs.some(tab => tab.id === id)) selections.delete(id);
  }
});

export const engine = computed({
  get: () => selections.get(state.active) ?? preferences.primary,
  set: (name: string) => { selections.set(state.active, name); },
});
export const isChat = computed(() => catalog['AI 引擎'].includes(engine.value));
export const placeholder = computed(() => isChat.value ? '向 ' + engine.value + ' 提问' : '使用 ' + engine.value + ' 搜索或输入网址');

export const orderedGroups = computed(() => Object.entries(catalog).map(([label, members]) => ({
  label, items: preferences.order.filter(name => members.includes(name)),
})));
export const groups = computed(() => orderedGroups.value.map(({ label, items }) => ({
  label, items: items.filter(name => !preferences.hidden.includes(name)),
})).filter(group => group.items.length));

watch(preferences, () => {
  for (const [id, name] of selections) {
    if (preferences.hidden.includes(name)) selections.delete(id);
  }
  try {
    localStorage.setItem(storageKey, JSON.stringify(preferences));
    message.value = '';
  } catch {
    message.value = '搜索与AI引擎设置保存失败，更改仅在本次运行期间生效。';
  }
});

export function swapEngines(first: string, second: string) {
  const order = preferences.order;
  const a = order.indexOf(first);
  const b = order.indexOf(second);
  [order[a], order[b]] = [order[b], order[a]];
}

export function resetEngines() {
  selections.clear();
  Object.assign(preferences, defaults());
}
