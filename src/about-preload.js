const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aboutAPI', {
  getInfo: () => ipcRenderer.invoke('about:get-info'),
  onInfo: (callback) => ipcRenderer.on('about-info', (_event, info) => callback(info)),
  updateAction: () => ipcRenderer.send('about:update-action'),
});
