const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('toolsMenu', {
  act: (action, value) => ipcRenderer.send('tools-menu:action', action, value),
  onState: callback => {
    ipcRenderer.on('tools-menu:state', (_event, state) => callback(state));
    ipcRenderer.send('tools-menu:action', 'ready');
  },
});
