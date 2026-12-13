const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('multiOrca', {
  request: (action, value) => ipcRenderer.invoke('multiorca:bar', action, value),
  listen: (handler) => ipcRenderer.on('multiorca:state', (_event, value) => handler(value))
})
