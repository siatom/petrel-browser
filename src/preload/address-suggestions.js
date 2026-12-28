const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('addressSuggestions', {
  onState: callback => ipcRenderer.on('address:state', (_event, state) => callback(state)),
  act: (action, value) => ipcRenderer.send('address:command', action, value),
});
