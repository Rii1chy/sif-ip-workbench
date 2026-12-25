const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isDesktopApp: true,
  fetchAmazonProduct: (payload) => ipcRenderer.invoke('fetch-amazon-product', payload),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
});
