const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('groovium', {
  say: (message) => ipcRenderer.send('from-page', message),
  hear: (listener) => ipcRenderer.on('to-page', (_event, message) => listener(message)),
});
