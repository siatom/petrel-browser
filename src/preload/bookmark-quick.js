const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bookmarkQuick', {
  act: (action, value) => ipcRenderer.send('bookmark-quick:action', action, value),
  onState: callback => {
    ipcRenderer.on('bookmark-quick:state', (_event, state) => callback(state));
    ipcRenderer.send('bookmark-quick:action', 'ready');
  },
});
