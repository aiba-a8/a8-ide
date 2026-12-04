const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('a8Windows', {
  platform: process.platform,
  send(message) {
    ipcRenderer.send('a8:operation', message);
  },
  onEvent(callback) {
    ipcRenderer.on('a8:event', (_event, message) => callback(message));
  }
});
