export const isMac = /Mac/i.test(navigator.platform);

const modifierOrder = ['Alt', 'Shift', 'Ctrl'] as const;
const modifierSymbols: Record<string, string> = { Alt: '⌥', Shift: '⇧', Ctrl: '⌘' };

const KEY_NAMES: Record<string, string> = {
  ' ': 'Space', Spacebar: 'Space', ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down',
  Esc: 'Escape', Escape: 'Escape', Del: 'Delete', Delete: 'Delete', Backspace: 'Backspace', Tab: 'Tab',
  Enter: 'Enter', Insert: 'Insert', PageUp: 'PageUp', PageDown: 'PageDown', Home: 'Home', End: 'End',
};
const KEY_DISPLAY: Record<string, string> = {
  Plus: '+', Left: '←', Right: '→', Up: '↑', Down: '↓', PageUp: 'PgUp', PageDown: 'PgDn',
};
const PUNCTUATION = new Set(['`', '-', ',', '.', '/', '[', ']', '\\', ';', "'"]);

function normalizeKeyboardKey(key: string): string {
  if (KEY_NAMES[key]) return KEY_NAMES[key];
  if (key === '+' || key === '=') return 'Plus';
  if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(key)) return key.toUpperCase();
  if (key.length === 1) {
    if (/[a-z0-9]/i.test(key)) return key.toUpperCase();
    if (PUNCTUATION.has(key)) return key;
  }
  return '';
}

// 将键盘事件转换为与主进程 shortcut-settings.js 一致的规范加速键字符串。
export function acceleratorFromEvent(event: KeyboardEvent): string {
  if (['Control', 'Shift', 'Alt', 'Meta', 'OS', 'AltGraph', 'CapsLock', 'Dead', 'Process', 'Unidentified'].includes(event.key)) return '';
  const key = normalizeKeyboardKey(event.key);
  if (!key) return '';
  const modifiers: string[] = [];
  const add = (name: string) => { if (!modifiers.includes(name)) modifiers.push(name); };
  if (isMac) {
    if (event.metaKey) add('Command');
    if (event.ctrlKey) add('Control');
  } else {
    if (event.ctrlKey) add('CommandOrControl');
    if (event.metaKey) add('Meta');
  }
  if (event.altKey) add('Alt');
  if (event.shiftKey && key !== 'Plus') add('Shift');
  // 与主进程规范顺序保持一致。
  const order = ['CommandOrControl', 'Command', 'Control', 'Alt', 'Shift', 'Meta'];
  const sorted = order.filter(name => modifiers.includes(name));
  return [...sorted, key].join('+');
}

export function formatShortcutParts(accelerator: string): string[] {
  const tokens = accelerator.split('+');
  const keyToken = tokens.pop() ?? '';
  const key = KEY_DISPLAY[keyToken] || (isMac && keyToken === 'Backspace' ? '⌫' : keyToken);
  if (!isMac) {
    const labels: Record<string, string> = { CommandOrControl: 'Ctrl', Command: 'Ctrl', Control: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Meta: 'Win' };
    return [...tokens.map(token => labels[token] || token), key];
  }
  const symbols: Record<string, string> = { CommandOrControl: '⌘', Command: '⌘', Control: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' };
  const order = ['Control', 'Alt', 'Shift', 'CommandOrControl', 'Command', 'Meta'];
  const modifiers = order.filter(name => tokens.includes(name)).map(name => symbols[name]);
  return [[...new Set(modifiers)].join('') + key];
}

export function formatShortcut(accelerator: string | undefined, fallback = ''): string {
  if (!accelerator) return fallback;
  return formatShortcutParts(accelerator).join('+');
}

export function shortcutLabel(text: string): string {
  if (!isMac) return text;
  const parts = text.endsWith('++') ? [...text.slice(0, -2).split('+'), '+'] : text.split('+');
  const modifiers = modifierOrder.filter(modifier => parts.includes(modifier));
  const key = parts.find(part => !(modifierOrder as readonly string[]).includes(part));
  return modifiers.map(modifier => modifierSymbols[modifier]).join('') + (key === 'Delete' ? '⌫' : key ?? '');
}
