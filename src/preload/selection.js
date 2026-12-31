const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('selectionPopup', {
  onState: callback => ipcRenderer.on('selection-popup:state', (_event, state) => callback(state)),
  ready: () => ipcRenderer.send('selection-popup:action', 'ready'),
  size: height => ipcRenderer.send('selection-popup:action', 'size', height),
  action: name => ipcRenderer.send('selection-popup:action', 'action', name),
  close: () => ipcRenderer.send('selection-popup:action', 'close'),
});
