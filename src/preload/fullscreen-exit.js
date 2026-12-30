const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fullscreenExit', {
  exit: () => ipcRenderer.send('fullscreen-exit:action', 'exit'),
});
