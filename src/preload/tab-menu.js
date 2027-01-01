const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tabMenu', {
  act: (action, value) => ipcRenderer.send('tab-menu:action', action, value),
  onState: callback => {
    ipcRenderer.on('tab-menu:state', (_event, state) => callback(state));
    ipcRenderer.send('tab-menu:action', 'ready');
  },
});
