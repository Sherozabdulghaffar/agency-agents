const { contextBridge, ipcRenderer } = require('electron');

// Small, explicit bridge. The renderer never gets Node itself.
contextBridge.exposeInMainWorld('agencyDesktop', {
  isDesktop: true,
  platform: process.platform,
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  openPath: (target) => ipcRenderer.invoke('open-path', target),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
});
