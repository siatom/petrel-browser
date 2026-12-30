const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bookmarkPopup', {
  act: (action, value) => ipcRenderer.send('bookmark-popup:action', action, value),
  onRename: callback => ipcRenderer.on('bookmark-popup:rename', (_event, key) => callback(key)),
  onRenamed: callback => ipcRenderer.on('bookmark-popup:renamed', (_event, value) => callback(value)),
  onRemoved: callback => ipcRenderer.on('bookmark-popup:removed', (_event, key) => callback(key)),
  onItems: callback => {
    ipcRenderer.on('bookmark-popup:items', (_event, value) => callback(value));
    ipcRenderer.send('bookmark-popup:action', 'ready');
  },
});
