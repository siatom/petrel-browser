// 地址栏“>”命令模式的命令表：标题与说明走 i18n，keywords 用于中英文别名匹配。
const addressCommands = [
  { id: 'open-settings', labelKey: 'command.openSettings', hintKey: 'command.openSettingsHint', keywords: 'settings preferences 设置' },
  { id: 'open-bookmarks', labelKey: 'command.openBookmarks', hintKey: 'command.openBookmarksHint', keywords: 'bookmarks bookmark manager 书签 管理' },
  { id: 'open-downloads', labelKey: 'command.openDownloads', hintKey: 'command.openDownloadsHint', keywords: 'downloads download 下载' },
  { id: 'open-history', labelKey: 'command.openHistory', hintKey: 'command.openHistoryHint', keywords: 'history 历史' },
  { id: 'open-passwords', labelKey: 'command.openPasswords', hintKey: 'command.openPasswordsHint', keywords: 'passwords password 密码' },
  { id: 'open-engines', labelKey: 'command.openEngines', hintKey: 'command.openEnginesHint', keywords: 'search engines engine 搜索 引擎' },
  { id: 'open-ai', labelKey: 'command.openAI', hintKey: 'command.openAIHint', keywords: 'ai model provider 模型 提供商' },
  { id: 'toggle-theme', labelKey: 'command.toggleTheme', hintKey: 'command.toggleThemeHint', keywords: 'theme dark light appearance 主题 深色 浅色' },
  { id: 'clear-cache', labelKey: 'command.clearCache', hintKey: 'command.clearCacheHint', keywords: 'cache clear 缓存 清理' },
  { id: 'new-folder', labelKey: 'command.newFolder', hintKey: 'command.newFolderHint', keywords: 'folder bookmark new 文件夹 书签' },
  { id: 'sleep-others', labelKey: 'command.sleepOthers', hintKey: 'command.sleepOthersHint', keywords: 'sleep tabs others 休眠 标签' },
  { id: 'new-tab', labelKey: 'command.newTab', hintKey: 'command.newTabHint', keywords: 'new tab 新建 标签' },
  { id: 'toggle-fullscreen', labelKey: 'command.toggleFullscreen', hintKey: 'command.toggleFullscreenHint', keywords: 'fullscreen full screen 全屏' },
];

function matchAddressCommands(query, t) {
  const term = typeof query === 'string' ? query.trim().toLocaleLowerCase() : '';
  const list = addressCommands.map(command => ({
    id: command.id,
    title: t(command.labelKey),
    subtitle: t(command.hintKey),
    keywords: command.keywords,
  }));
  if (!term) return list;
  return list.filter(command =>
    command.title.toLocaleLowerCase().includes(term) ||
    command.id.includes(term) ||
    command.keywords.toLocaleLowerCase().includes(term));
}

module.exports = { addressCommands, matchAddressCommands };
