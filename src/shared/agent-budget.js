'use strict';

// Token 预算契约（2.5 冻结口径，C1 预算管理器与 C4 门禁共用）。
// 数值为“标准模式”默认上限，运行时可经配置放宽/收紧，但预算项与硬上限语义不可省略。

const TOKEN_BUDGET = Object.freeze({
  unit: 'tokens',

  // 各段预算（单次请求内）
  segments: Object.freeze({
    systemSkills: 2500,   // 系统提示 + 技能
    toolSchemas: 3000,    // 工具 schema
    autoContext: 1200,    // 自动上下文（快照摘要 + 标签页摘要）
    toolResult: 800,      // 单次工具结果进入模型的部分
  }),

  // 系统提示与技能
  skills: Object.freeze({
    maxInjected: 3,
    maxCharsPerSkill: 1500,
  }),

  // 工具路由（C3）
  toolRouting: Object.freeze({
    maxTools: 18,
  }),

  // 历史消息
  history: Object.freeze({
    maxWindowRatio: 0.3,       // 历史消息 ≤ 上下文窗口的 30%
    recentFullToolRounds: 2,   // 最近 2 轮保留完整工具结果，更早折叠
  }),

  // 单次请求总输入
  request: Object.freeze({
    maxWindowRatio: 0.5,       // ≤ 上下文窗口的 50%
  }),

  // 单任务累计输入
  task: Object.freeze({
    defaultMaxInputTokens: 300000,
    warnRatio: 0.8,   // 80% 提示
    pauseRatio: 1.0,  // 100% 暂停并询问
  }),

  // 估算器（按字符类别近似，留校准系数）
  estimate: Object.freeze({
    cjkPerToken: 1,
    latinCharsPerToken: 4,
    otherCharsPerToken: 4,
    calibration: 1.0,
    targetErrorRatio: 0.15, // 与真实 usage 偏差目标 ≤15%
  }),

  // 裁剪保留优先级（由高到低，T5）
  trimPriority: Object.freeze([
    'system-core',
    'latest-user',
    'recent-tool-results',
    'conversation-summary',
    'older-history',
  ]),
});

// 可配置上限的合法范围（S13 权限中心 / S6 策略存储校验用）
const TOKEN_BUDGET_BOUNDS = Object.freeze({
  maxRequestInputTokens: Object.freeze({ min: 1000, max: 2000000 }),
  maxTaskInputTokens: Object.freeze({ min: 10000, max: 5000000 }),
  toolResultTokens: Object.freeze({ min: 100, max: 4000 }),
  autoContextTokens: Object.freeze({ min: 200, max: 4000 }),
  historyWindowRatio: Object.freeze({ min: 0.1, max: 0.5 }),
});

module.exports = { TOKEN_BUDGET, TOKEN_BUDGET_BOUNDS };
