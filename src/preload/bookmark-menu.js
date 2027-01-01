const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bookmarkMenu', {
  act: (action, value) => ipcRenderer.send('bookmark-menu:action', action, value),
  onState: callback => {
    ipcRenderer.on('bookmark-menu:state', (_event, state) => callback(state));
    ipcRenderer.send('bookmark-menu:action', 'ready');
  },
});
