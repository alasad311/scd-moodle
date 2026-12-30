const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('connectionAPI', {
  getScreen: () => ipcRenderer.invoke('connection:get-screen'),
  onScreen: (callback) => ipcRenderer.on('connection-screen', (_event, screen) => callback(screen)),
  action: (name) => ipcRenderer.send('connection:action', name),
});
