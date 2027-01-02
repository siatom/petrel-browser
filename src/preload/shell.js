const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('browser', {
  platform: process.platform,
  act: (action, value) => ipcRenderer.send('browser:action', action, value),
  onState: callback => ipcRenderer.on('browser:state', (_, state) => callback(state)),
  // 菜单/快捷键打开设置页时携带目标分类（AI / 翻译 / 搜索引擎）。
  onSettingsSection: callback => ipcRenderer.on('browser:settings-section', (_, section) => callback(section)),
  initialState: () => ipcRenderer.invoke('browser:state'),
  onDownloads: callback => ipcRenderer.on('browser:downloads', (_, rows) => callback(rows)),
  onDownloadProgress: callback => ipcRenderer.on('browser:download-progress', (_, rows) => callback(rows)),
  onFocus: callback => ipcRenderer.on('browser:focus', () => callback()),
  onBookmarkCommand: callback => ipcRenderer.on('browser:bookmark-command', (_, command) => callback(command)),
  onResize: callback => ipcRenderer.on('browser:resize', (_, width) => callback(width)),
  managePassword: (action, value) => ipcRenderer.invoke('password:manage', action, value),
  clearBrowsingData: (selection, minutes) => ipcRenderer.invoke('browser:clear-data', selection, minutes),
  manageHistory: (action, value) => ipcRenderer.invoke('history:manage', action, value),
  suggestAddress: value => ipcRenderer.invoke('address:suggest', value),
  addressCommand: (action, value) => ipcRenderer.send('address:command', action, value),
  onAddressClosed: callback => ipcRenderer.on('address:closed', (_event, reason) => callback(reason)),
  manageTranslation: (action, value) => ipcRenderer.invoke('translation:settings', action, value),
  manageAI: (action, value) => ipcRenderer.invoke('ai:settings', action, value),
  speechStatus: () => ipcRenderer.invoke('speech:status'),
  transcribeSpeech: payload => ipcRenderer.invoke('speech:transcribe', payload),
  manageAgent: (action, value) => ipcRenderer.invoke('agent:manage', action, value),
  onAgentState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('agent:state', listener);
    return () => ipcRenderer.removeListener('agent:state', listener);
  },
  onAgentDelta: callback => {
    const listener = (_event, delta) => callback(delta);
    ipcRenderer.on('agent:delta', listener);
    return () => ipcRenderer.removeListener('agent:delta', listener);
  },
  // A7 入口事件：{ action: 'ask'|'summarize'|'explain'|'translate', text: string }。
  onAgentEntry: callback => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('agent:entry', listener);
    return () => ipcRenderer.removeListener('agent:entry', listener);
  },
  manageAbout: (action, value) => ipcRenderer.invoke('about:manage', action, value),
  manageDownloadEngines: (action, value) => ipcRenderer.invoke('download-engines:settings', action, value),
  manageDownloadSettings: (action, value) => ipcRenderer.invoke('download:settings', action, value),
  listFonts: () => ipcRenderer.invoke('font:list'),
  managePrint: (action, value) => ipcRenderer.invoke('print:manage', action, value),
});
