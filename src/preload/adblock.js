const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('adblockPopup', {
  act: (action, value) => ipcRenderer.send('adblock-popup:action', action, value),
  onState: callback => {
    ipcRenderer.on('adblock-popup:state', (_event, state) => callback(state));
    ipcRenderer.send('adblock-popup:action', 'ready');
  },
});
