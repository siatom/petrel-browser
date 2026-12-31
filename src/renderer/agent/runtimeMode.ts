// A8 运行模式与 P4 降级状态的纯逻辑归一化，供侧栏与设置页复用。
import type { AgentDegradeState, AgentRuntimeMode } from '../api/bridge';

export const RUNTIME_MODES: readonly AgentRuntimeMode[] = ['readonly', 'standard', 'agent'];
export const DEFAULT_RUNTIME_MODE: AgentRuntimeMode = 'standard';

export function isRuntimeMode(value: unknown): value is AgentRuntimeMode {
  return typeof value === 'string' && (RUNTIME_MODES as readonly string[]).includes(value);
}

export function normalizeRuntimeMode(value: unknown): AgentRuntimeMode {
  return isRuntimeMode(value) ? value : DEFAULT_RUNTIME_MODE;
}

// 兼容两种降级形态：
// - 主进程直接透传 runtime-mode.js 的 snapshot：{ state: 'normal'|'degraded', level: 0|1|2, ... }
// - 归一化包装：{ active: boolean, level: 'none'|'soft'|'hard', ... }
export function isDegradeActive(degrade: AgentDegradeState | null | undefined): boolean {
  if (!degrade || typeof degrade !== 'object') return false;
  if (typeof degrade.active === 'boolean') return degrade.active;
  if (typeof degrade.state === 'string') return degrade.state === 'degraded';
  const level = degrade.level;
  if (typeof level === 'number') return level > 0;
  if (typeof level === 'string') {
    const normalized = level.trim().toLowerCase();
    return normalized !== '' && normalized !== 'none' && normalized !== 'normal' && normalized !== '0';
  }
  return Array.isArray(degrade.reasons) && degrade.reasons.length > 0;
}

export function degradeReasonList(degrade: AgentDegradeState | null | undefined): string[] {
  if (!degrade || typeof degrade !== 'object') return [];
  const list: string[] = [];
  if (Array.isArray(degrade.reasons)) {
    for (const item of degrade.reasons) {
      if (typeof item === 'string' && item && !list.includes(item)) list.push(item);
    }
  } else if (typeof degrade.reason === 'string' && degrade.reason) {
    list.push(degrade.reason);
  }
  return list;
}
