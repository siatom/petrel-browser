const fs = require('node:fs');
const path = require('node:path');
const { RUNTIME_MODE_LIST } = require('../shared/agent-policy');

const DEFAULT_MAX_STEPS = 50;
const MIN_MAX_STEPS = 1;
const MAX_MAX_STEPS = 100;
// 0 表示自动按模型名推断上下文窗口。
const DEFAULT_CONTEXT_WINDOW = 0;
const MIN_CONTEXT_WINDOW = 1024;
const MAX_CONTEXT_WINDOW = 10000000;
// A8 运行模式持久化缺省值（合法值为 shared/agent-policy 的 RUNTIME_MODE_LIST）。
const DEFAULT_RUNTIME_MODE = 'standard';

function defaultAgentSettings() {
  return { maxSteps: DEFAULT_MAX_STEPS, contextWindow: DEFAULT_CONTEXT_WINDOW, runtimeMode: DEFAULT_RUNTIME_MODE };
}

// 归一化运行模式：合法值（readonly / standard / agent，大小写不敏感）返回小写值，非法/缺失返回 null（由调用方决定回退）。
function parseRuntimeMode(value) {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  return RUNTIME_MODE_LIST.includes(lower) ? lower : null;
}

// 严格解析设置项输入，非法值返回 null，由调用方决定报错或回退默认值。
function parseMaxSteps(value) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < MIN_MAX_STEPS || number > MAX_MAX_STEPS) {
    return null;
  }
  return number;
}

function parseContextWindow(value) {
  if (value === '' || value === null || value === undefined) return DEFAULT_CONTEXT_WINDOW;
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isInteger(number)) return null;
  if (number === 0) return DEFAULT_CONTEXT_WINDOW;
  if (number < MIN_CONTEXT_WINDOW || number > MAX_CONTEXT_WINDOW) return null;
  return number;
}

function normalizeAgentSettings(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const steps = parseMaxSteps(source.maxSteps);
  const contextWindow = parseContextWindow(source.contextWindow);
  const runtimeMode = parseRuntimeMode(source.runtimeMode);
  return {
    maxSteps: steps === null ? DEFAULT_MAX_STEPS : steps,
    contextWindow: contextWindow === null ? DEFAULT_CONTEXT_WINDOW : contextWindow,
    runtimeMode: runtimeMode === null ? DEFAULT_RUNTIME_MODE : runtimeMode,
  };
}

// 读取设置文件原始对象（缺失/损坏/非对象返回 {}），供调用方区分“未持久化 runtimeMode”与非法值。
function readStoredAgentSettings(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function loadAgentSettings(file) {
  try {
    return normalizeAgentSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return defaultAgentSettings();
  }
}

function saveAgentSettings(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(normalizeAgentSettings(settings), null, 2), 'utf8');
  fs.renameSync(file + '.tmp', file);
}

module.exports = {
  DEFAULT_MAX_STEPS,
  MIN_MAX_STEPS,
  MAX_MAX_STEPS,
  DEFAULT_CONTEXT_WINDOW,
  MIN_CONTEXT_WINDOW,
  MAX_CONTEXT_WINDOW,
  DEFAULT_RUNTIME_MODE,
  defaultAgentSettings,
  parseMaxSteps,
  parseContextWindow,
  parseRuntimeMode,
  normalizeAgentSettings,
  readStoredAgentSettings,
  loadAgentSettings,
  saveAgentSettings,
};
