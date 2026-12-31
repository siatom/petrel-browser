const { t } = require('./i18n');

// 历史记录时间范围预设（分钟），与清除浏览数据对话框及 Agent 共用。
const HISTORY_RANGE_MINUTES = { '15m': 15, '1h': 60, '24h': 1440, '7d': 10080, '4w': 40320 };

// 解析 YYYY-MM-DD 为本地日期时间戳；endOfDay 为 true 时返回次日零点（用于包含结束当天的整天）。
function parseLocalDate(value, endOfDay = false) {
  if (typeof value !== 'string') return NaN;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return NaN;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(year, month, day);
  if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) return NaN;
  if (endOfDay) date.setDate(day + 1);
  return date.getTime();
}

// 解析 Agent 传入的时间参数：YYYY-MM-DD 按本地日期零点，其余按 Date.parse（未带时区时视为本地时间）。
function parseAgentTime(value) {
  if (typeof value !== 'string') return NaN;
  const text = value.trim();
  if (!text) return NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return parseLocalDate(text, false);
  const timestamp = Date.parse(text);
  return Number.isFinite(timestamp) ? timestamp : NaN;
}

// 历史记录列表的时间范围筛选：预设区间相对当前时间；custom 按本地日期范围（含首尾整天）。
function historyRangeFilter(range, from, to) {
  if (range === undefined || range === null || range === '' || range === 'all') return { since: 0, until: 0 };
  if (typeof range !== 'string') return { error: t('history.error.invalidRange') };
  if (Object.prototype.hasOwnProperty.call(HISTORY_RANGE_MINUTES, range)) {
    return { since: Date.now() - HISTORY_RANGE_MINUTES[range] * 60000, until: 0 };
  }
  if (range !== 'custom') return { error: t('history.error.invalidRange') };
  const present = value => value !== undefined && value !== null && value !== '';
  if ((present(from) && typeof from !== 'string') || (present(to) && typeof to !== 'string')) {
    return { error: t('history.error.invalidRange') };
  }
  const hasFrom = typeof from === 'string' && from.trim() !== '';
  const hasTo = typeof to === 'string' && to.trim() !== '';
  const since = hasFrom ? parseLocalDate(from, false) : 0;
  const until = hasTo ? parseLocalDate(to, true) : 0;
  if ((hasFrom && !Number.isFinite(since)) || (hasTo && !Number.isFinite(until))) {
    return { error: t('history.error.invalidRange') };
  }
  if (since && until && since >= until) return { error: t('history.error.invalidRange') };
  return { since, until };
}

module.exports = { HISTORY_RANGE_MINUTES, parseLocalDate, parseAgentTime, historyRangeFilter };
