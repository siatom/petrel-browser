'use strict';

// 燕灵 Agent 工具元数据表（S2 冻结）。策略引擎、外发闸门、工具路由与审计均以此表为准。
// 键必须与 src/main/agent.js 的 TOOLS 一一对应；新增工具须同时更新本表，否则策略引擎按未知工具拒绝。

const { ACTION_RISKS, EGRESS_LEVELS } = require('./agent-policy');

const TOOL_GROUPS = Object.freeze({
  READ: 'read',
  PAGE: 'page',
  BROWSER: 'browser',
  BOOKMARKS: 'bookmarks',
  SETTINGS: 'settings',
  HISTORY: 'history',
  NETWORK: 'network',
  SKILLS: 'skills',
});
const TOOL_GROUP_LIST = Object.freeze(Object.values(TOOL_GROUPS));

/**
 * 字段说明：
 * - risk：动作风险等级 R0–R3
 * - dataLevel：工具结果/输入携带的最高外发数据等级（实际放行以 S11 最终 payload 扫描为准）
 * - reads：读取的数据域，用于审计与文档
 * - sideEffects：none | read | local-write | external | script | credential
 * - alwaysConfirm：无论策略模式如何都必须逐次确认（R3 与 fill_saved_login）
 * - persistable：是否允许“本会话该站点不再询问”/持久站点规则放行
 * - confirmTemplate：确认文案 i18n 键；null 表示由 S8 确认条按工具标签与参数通用渲染
 * - outputProfile：典型输出规模档位（C1 预算与 C2 外置参考）
 * - duration：典型耗时档位 instant < fast < medium < slow / variable（P1/P4 参考）
 */
const TOOL_META = Object.freeze({
  // ---- 浏览器只读 ----
  get_browser_state: Object.freeze({
    name: 'get_browser_state', group: 'read', risk: 'R0', dataLevel: 'L2',
    reads: ['browser-state', 'tabs', 'performance', 'security-overview'],
    sideEffects: 'read', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'medium', typicalChars: 1200, maxChars: 4000 },
    duration: 'fast',
  }),
  list_bookmarks: Object.freeze({
    name: 'list_bookmarks', group: 'bookmarks', risk: 'R0', dataLevel: 'L2',
    reads: ['user-data:bookmarks'], sideEffects: 'read', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'medium', typicalChars: 2500, maxChars: 12000 },
    duration: 'fast',
  }),
  search_history: Object.freeze({
    name: 'search_history', group: 'history', risk: 'R0', dataLevel: 'L2',
    reads: ['user-data:history'], sideEffects: 'read', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'medium', typicalChars: 2000, maxChars: 10000 },
    duration: 'fast',
  }),
  list_skills: Object.freeze({
    name: 'list_skills', group: 'skills', risk: 'R0', dataLevel: 'L2',
    reads: ['user-data:skills'], sideEffects: 'read', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'small', typicalChars: 600, maxChars: 4000 },
    duration: 'instant',
  }),
  get_network_requests: Object.freeze({
    name: 'get_network_requests', group: 'network', risk: 'R0', dataLevel: 'L2',
    reads: ['network'], sideEffects: 'read', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'medium', typicalChars: 3000, maxChars: 20000 },
    duration: 'fast',
  }),
  get_response_body: Object.freeze({
    name: 'get_response_body', group: 'network', risk: 'R0', dataLevel: 'L2',
    reads: ['network:response-body'], sideEffects: 'read', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'large', typicalChars: 8000, maxChars: 20000 },
    duration: 'medium',
  }),

  // ---- 页面 ----
  read_page: Object.freeze({
    name: 'read_page', group: 'page', risk: 'R0', dataLevel: 'L1',
    reads: ['page:text', 'page:elements'], sideEffects: 'read', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'large', typicalChars: 4000, maxChars: 20000 },
    duration: 'medium',
  }),
  click_element: Object.freeze({
    name: 'click_element', group: 'page', risk: 'R2', dataLevel: 'L1',
    reads: ['page:elements'], sideEffects: 'external', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 200, maxChars: 1000 },
    duration: 'fast',
  }),
  type_text: Object.freeze({
    name: 'type_text', group: 'page', risk: 'R2', dataLevel: 'L1',
    reads: ['page:forms'], sideEffects: 'external', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 200, maxChars: 1000 },
    duration: 'fast',
  }),
  scroll_page: Object.freeze({
    name: 'scroll_page', group: 'page', risk: 'R1', dataLevel: 'L1',
    reads: ['page:scroll'], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 160, maxChars: 400 },
    duration: 'instant',
  }),
  wait: Object.freeze({
    name: 'wait', group: 'page', risk: 'R0', dataLevel: 'L0',
    reads: [], sideEffects: 'none', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 60, maxChars: 200 },
    duration: 'slow',
  }),
  run_page_script: Object.freeze({
    name: 'run_page_script', group: 'page', risk: 'R3', dataLevel: 'L2',
    reads: ['page:script', 'page:dom', 'page:storage'], sideEffects: 'script', alwaysConfirm: true, persistable: false,
    confirmTemplate: 'agent.confirm.runPageScript', outputProfile: { tier: 'large', typicalChars: 2000, maxChars: 20000 },
    duration: 'variable',
  }),
  fill_saved_login: Object.freeze({
    name: 'fill_saved_login', group: 'page', risk: 'R2', dataLevel: 'L2',
    reads: ['credentials'], sideEffects: 'credential', alwaysConfirm: true, persistable: false,
    confirmTemplate: 'agent.confirm.fillSavedLogin', outputProfile: { tier: 'small', typicalChars: 400, maxChars: 2000 },
    duration: 'medium',
  }),

  // ---- 浏览器控制 / 导航 ----
  navigate: Object.freeze({
    name: 'navigate', group: 'browser', risk: 'R3', dataLevel: 'L1',
    reads: ['page:url'], sideEffects: 'external', alwaysConfirm: true, persistable: false,
    confirmTemplate: 'agent.confirm.navigate', outputProfile: { tier: 'tiny', typicalChars: 120, maxChars: 400 },
    duration: 'fast',
  }),
  open_tab: Object.freeze({
    name: 'open_tab', group: 'browser', risk: 'R2', dataLevel: 'L1',
    reads: ['tabs'], sideEffects: 'external', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 120, maxChars: 400 },
    duration: 'fast',
  }),
  close_tab: Object.freeze({
    name: 'close_tab', group: 'browser', risk: 'R2', dataLevel: 'L1',
    reads: ['tabs'], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 120, maxChars: 400 },
    duration: 'fast',
  }),
  switch_tab: Object.freeze({
    name: 'switch_tab', group: 'browser', risk: 'R1', dataLevel: 'L1',
    reads: ['tabs'], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 200, maxChars: 600 },
    duration: 'fast',
  }),
  page_history: Object.freeze({
    name: 'page_history', group: 'browser', risk: 'R2', dataLevel: 'L1',
    reads: ['page:navigation'], sideEffects: 'external', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 120, maxChars: 400 },
    duration: 'fast',
  }),
  clear_history: Object.freeze({
    name: 'clear_history', group: 'history', risk: 'R3', dataLevel: 'L0',
    reads: ['user-data:history'], sideEffects: 'local-write', alwaysConfirm: true, persistable: false,
    confirmTemplate: 'agent.confirm.clearHistory', outputProfile: { tier: 'small', typicalChars: 200, maxChars: 800 },
    duration: 'fast',
  }),

  // ---- 浏览器设置（可逆本地变更） ----
  set_theme: Object.freeze({
    name: 'set_theme', group: 'settings', risk: 'R1', dataLevel: 'L0',
    reads: [], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 80, maxChars: 300 },
    duration: 'instant',
  }),
  set_language: Object.freeze({
    name: 'set_language', group: 'settings', risk: 'R1', dataLevel: 'L0',
    reads: [], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 80, maxChars: 300 },
    duration: 'instant',
  }),
  set_font: Object.freeze({
    name: 'set_font', group: 'settings', risk: 'R1', dataLevel: 'L0',
    reads: [], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 120, maxChars: 400 },
    duration: 'fast',
  }),
  set_adblock: Object.freeze({
    name: 'set_adblock', group: 'settings', risk: 'R1', dataLevel: 'L0',
    reads: [], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 80, maxChars: 300 },
    duration: 'fast',
  }),
  set_performance: Object.freeze({
    name: 'set_performance', group: 'settings', risk: 'R1', dataLevel: 'L0',
    reads: [], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'small', typicalChars: 240, maxChars: 800 },
    duration: 'fast',
  }),
  set_security: Object.freeze({
    name: 'set_security', group: 'settings', risk: 'R2', dataLevel: 'L2',
    reads: ['security-overview'], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'medium', typicalChars: 900, maxChars: 3000 },
    duration: 'fast',
  }),
  set_bookmark_bar_mode: Object.freeze({
    name: 'set_bookmark_bar_mode', group: 'settings', risk: 'R1', dataLevel: 'L0',
    reads: [], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 80, maxChars: 300 },
    duration: 'instant',
  }),
  zoom_page: Object.freeze({
    name: 'zoom_page', group: 'settings', risk: 'R1', dataLevel: 'L0',
    reads: ['page:zoom'], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 100, maxChars: 300 },
    duration: 'instant',
  }),
  open_panel: Object.freeze({
    name: 'open_panel', group: 'settings', risk: 'R1', dataLevel: 'L0',
    reads: [], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 80, maxChars: 300 },
    duration: 'instant',
  }),
  close_panel: Object.freeze({
    name: 'close_panel', group: 'settings', risk: 'R1', dataLevel: 'L0',
    reads: [], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 80, maxChars: 300 },
    duration: 'instant',
  }),

  // ---- 书签 ----
  add_bookmark: Object.freeze({
    name: 'add_bookmark', group: 'bookmarks', risk: 'R2', dataLevel: 'L1',
    reads: ['page:title', 'page:url', 'user-data:bookmarks'], sideEffects: 'local-write',
    alwaysConfirm: false, persistable: true, confirmTemplate: null,
    outputProfile: { tier: 'small', typicalChars: 200, maxChars: 800 }, duration: 'fast',
  }),
  remove_bookmark: Object.freeze({
    name: 'remove_bookmark', group: 'bookmarks', risk: 'R2', dataLevel: 'L0',
    reads: ['user-data:bookmarks'], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 120, maxChars: 400 },
    duration: 'fast',
  }),
  update_bookmark: Object.freeze({
    name: 'update_bookmark', group: 'bookmarks', risk: 'R2', dataLevel: 'L0',
    reads: ['user-data:bookmarks'], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'small', typicalChars: 200, maxChars: 800 },
    duration: 'fast',
  }),
  create_bookmark_folder: Object.freeze({
    name: 'create_bookmark_folder', group: 'bookmarks', risk: 'R2', dataLevel: 'L0',
    reads: ['user-data:bookmarks'], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'small', typicalChars: 200, maxChars: 800 },
    duration: 'fast',
  }),
  move_bookmark: Object.freeze({
    name: 'move_bookmark', group: 'bookmarks', risk: 'R2', dataLevel: 'L0',
    reads: ['user-data:bookmarks'], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 160, maxChars: 600 },
    duration: 'fast',
  }),

  // ---- 技能 ----
  save_skill: Object.freeze({
    name: 'save_skill', group: 'skills', risk: 'R2', dataLevel: 'L2',
    reads: ['user-data:skills'], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'small', typicalChars: 300, maxChars: 2000 },
    duration: 'fast',
  }),
  delete_skill: Object.freeze({
    name: 'delete_skill', group: 'skills', risk: 'R3', dataLevel: 'L0',
    reads: ['user-data:skills'], sideEffects: 'local-write', alwaysConfirm: true, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 80, maxChars: 300 },
    duration: 'fast',
  }),

  // ---- 工具结果外置读取（C2） ----
  get_tool_output: Object.freeze({
    name: 'get_tool_output', group: 'read', risk: 'R0', dataLevel: 'L2',
    reads: ['artifacts'], sideEffects: 'read', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'large', typicalChars: 4000, maxChars: 12000 },
    duration: 'fast',
  }),

  // ---- 视觉能力（A5） ----
  // 截图本身是只读页面动作，但产物是包含页面全部可见信息的图像（L2 敏感）：
  // - risk R1：不改变页面与本地状态；严格模式由 R1 默认收紧为动作确认，标准模式自动放行；
  // - dataLevel L2：图像外发必须经 S11 外发闸门确认，只有用户显式选择“原样发送”才附图像，
  //   其余情况（拒绝/仅脱敏/无痕/严格模式）一律降级为不含图像的文本；
  // - persistable false：截图不做“本会话该站点不再询问”的自动放行记忆。
  capture_screenshot: Object.freeze({
    name: 'capture_screenshot', group: 'read', risk: 'R1', dataLevel: 'L2',
    reads: ['page:screenshot'], sideEffects: 'read', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'small', typicalChars: 400, maxChars: 1200 },
    duration: 'fast',
  }),

  // ---- 上下文 Provider 只读工具（A4） ----
  // 控制台日志与控制台消息属页面运行信息（L1，不强制确认，仅经脱敏与外发闸门）；
  // 存储摘要来自 local/sessionStorage（L2 敏感，只读）。
  get_console_logs: Object.freeze({
    name: 'get_console_logs', group: 'network', risk: 'R0', dataLevel: 'L1',
    reads: ['providers:console'], sideEffects: 'read', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'small', typicalChars: 800, maxChars: 6000 },
    duration: 'instant',
  }),
  get_storage_summary: Object.freeze({
    name: 'get_storage_summary', group: 'network', risk: 'R0', dataLevel: 'L2',
    reads: ['providers:storage'], sideEffects: 'read', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'medium', typicalChars: 1500, maxChars: 8000 },
    duration: 'instant',
  }),
  list_downloads: Object.freeze({
    name: 'list_downloads', group: 'network', risk: 'R0', dataLevel: 'L1',
    reads: ['providers:downloads'], sideEffects: 'read', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'small', typicalChars: 600, maxChars: 4000 },
    duration: 'instant',
  }),

  // ---- 长期记忆（A11，字段与 src/main/agent-memory.js 的 MEMORY_TOOL_META 完全一致） ----
  save_memory: Object.freeze({
    name: 'save_memory', group: 'skills', risk: 'R1', dataLevel: 'L2',
    reads: ['user-data:memory'], sideEffects: 'local-write', alwaysConfirm: false, persistable: true,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 180, maxChars: 1000 },
    duration: 'instant',
  }),
  list_memories: Object.freeze({
    name: 'list_memories', group: 'skills', risk: 'R0', dataLevel: 'L2',
    reads: ['user-data:memory'], sideEffects: 'read', alwaysConfirm: false, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'small', typicalChars: 800, maxChars: 4000 },
    duration: 'instant',
  }),
  delete_memory: Object.freeze({
    name: 'delete_memory', group: 'skills', risk: 'R2', dataLevel: 'L0',
    reads: ['user-data:memory'], sideEffects: 'local-write', alwaysConfirm: true, persistable: false,
    confirmTemplate: null, outputProfile: { tier: 'tiny', typicalChars: 80, maxChars: 300 },
    duration: 'instant',
  }),
});

const TOOL_NAMES = Object.freeze(Object.keys(TOOL_META));

const TOOLS_BY_GROUP = Object.freeze(
  TOOL_GROUP_LIST.reduce((acc, group) => {
    acc[group] = Object.freeze(TOOL_NAMES.filter(name => TOOL_META[name].group === group));
    return acc;
  }, {}),
);

/** 读取模式（A8 readonly）允许的工具：仅 R0/R1 */
const READONLY_TOOL_NAMES = Object.freeze(TOOL_NAMES.filter(name => {
  const risk = TOOL_META[name].risk;
  return risk === ACTION_RISKS.R0 || risk === ACTION_RISKS.R1;
}));

/** 总是需要逐次确认的工具（R3 与 fill_saved_login） */
const ALWAYS_CONFIRM_TOOLS = Object.freeze(TOOL_NAMES.filter(name => TOOL_META[name].alwaysConfirm));

function getToolMeta(name) {
  return Object.prototype.hasOwnProperty.call(TOOL_META, name) ? TOOL_META[name] : null;
}

function isKnownTool(name) {
  return Object.prototype.hasOwnProperty.call(TOOL_META, name);
}

/** 数据等级最大上限辅助：表内最高等级（用于测试断言口径） */
function toolMaxDataLevel(names = TOOL_NAMES) {
  const order = { L0: 0, L1: 1, L2: 2, L3: 3 };
  let best = EGRESS_LEVELS.L0;
  for (const name of names) {
    const level = TOOL_META[name]?.dataLevel;
    if (level && order[level] > order[best]) best = level;
  }
  return best;
}

module.exports = {
  TOOL_GROUPS,
  TOOL_GROUP_LIST,
  TOOL_META,
  TOOL_NAMES,
  TOOLS_BY_GROUP,
  READONLY_TOOL_NAMES,
  ALWAYS_CONFIRM_TOOLS,
  getToolMeta,
  isKnownTool,
  toolMaxDataLevel,
};
