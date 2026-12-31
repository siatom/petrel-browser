const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('findPopup', {
  act: (action, value) => ipcRenderer.send('find-popup:action', action, value),
  onState: callback => {
    ipcRenderer.on('find-popup:state', (_event, state) => callback(state));
    ipcRenderer.send('find-popup:action', 'ready');
  },
  onFocus: callback => ipcRenderer.on('find-popup:focus', () => callback()),
});
