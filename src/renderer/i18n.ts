import { ref } from 'vue';
import zhCN from '../shared/i18n/zh-CN.json';
import enUS from '../shared/i18n/en-US.json';

export const LANGUAGES = [
  { id: 'zh-CN', label: '简体中文' },
  { id: 'en-US', label: 'English' },
] as const;
export type Language = (typeof LANGUAGES)[number]['id'];

const CATALOGS: Record<Language, Record<string, string>> = {
  'zh-CN': zhCN as Record<string, string>,
  'en-US': enUS as Record<string, string>,
};
const DOCUMENT_LANG: Record<Language, string> = { 'zh-CN': 'zh-CN', 'en-US': 'en' };

export const language = ref<Language>('zh-CN');

export function normalizeLanguage(value: unknown): Language | null {
  return LANGUAGES.some(item => item.id === value) ? value as Language : null;
}

export function setLanguage(value: unknown): void {
  const next = normalizeLanguage(value);
  if (!next || next === language.value) return;
  language.value = next;
  document.documentElement.lang = DOCUMENT_LANG[next];
}

export function t(key: string, vars?: Record<string, string | number>): string {
  const catalog = CATALOGS[language.value];
  let text = catalog[key] ?? CATALOGS['zh-CN'][key] ?? key;
  if (vars) {
    text = text.replace(/\{(\w+)\}/g, (match, name: string) => (vars[name] === undefined ? match : String(vars[name])));
  }
  return text;
}
