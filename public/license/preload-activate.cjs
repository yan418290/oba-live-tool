const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('licenseBridge', {
  getStatus: () => ipcRenderer.invoke('license:get-status'),
  activate: code => ipcRenderer.invoke('license:activate', code),
  claimTrial: () => ipcRenderer.invoke('license:claim-trial'),
  finish: () => ipcRenderer.invoke('license:finish'),
  quit: () => ipcRenderer.invoke('license:quit'),
})
