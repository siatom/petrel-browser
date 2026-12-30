export const isMac = /Mac/i.test(navigator.platform);

const modifierOrder = ['Alt', 'Shift', 'Ctrl'] as const;
const modifierSymbols: Record<string, string> = { Alt: '⌥', Shift: '⇧', Ctrl: '⌘' };

export function shortcutLabel(text: string): string {
  if (!isMac) return text;
  const parts = text.endsWith('++') ? [...text.slice(0, -2).split('+'), '+'] : text.split('+');
  const modifiers = modifierOrder.filter(modifier => parts.includes(modifier));
  const key = parts.find(part => !(modifierOrder as readonly string[]).includes(part));
  return modifiers.map(modifier => modifierSymbols[modifier]).join('') + (key === 'Delete' ? '⌫' : key ?? '');
}
