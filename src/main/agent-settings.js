const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MAX_STEPS = 20;
const MIN_MAX_STEPS = 1;
const MAX_MAX_STEPS = 100;
// 0 表示自动按模型名推断上下文窗口。
const DEFAULT_CONTEXT_WINDOW = 0;
const MIN_CONTEXT_WINDOW = 1024;
const MAX_CONTEXT_WINDOW = 10000000;

function defaultAgentSettings() {
  return { maxSteps: DEFAULT_MAX_STEPS, contextWindow: DEFAULT_CONTEXT_WINDOW };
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
  const source = value && typeof value === 'object' ? value : {};
  const steps = parseMaxSteps(source.maxSteps);
  const contextWindow = parseContextWindow(source.contextWindow);
  return {
    maxSteps: steps === null ? DEFAULT_MAX_STEPS : steps,
    contextWindow: contextWindow === null ? DEFAULT_CONTEXT_WINDOW : contextWindow,
  };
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
  defaultAgentSettings,
  parseMaxSteps,
  parseContextWindow,
  normalizeAgentSettings,
  loadAgentSettings,
  saveAgentSettings,
};
