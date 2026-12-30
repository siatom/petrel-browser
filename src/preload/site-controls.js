const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('siteControls', {
  act: (action, value) => ipcRenderer.send('site-controls:action', action, value),
  onState: callback => {
    ipcRenderer.on('site-controls:state', (_event, state) => callback(state));
    ipcRenderer.send('site-controls:action', 'ready');
  },
});
