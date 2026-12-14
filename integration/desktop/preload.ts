import { contextBridge, ipcRenderer as nativeIpc } from 'electron'
const ipcRenderer = {
  invoke: (key, ...args) => nativeIpc.invoke('multiorca:' + key, ...args),
  send: (key, ...args) => nativeIpc.send('multiorca:' + key, ...args),
  sendSync: (key, ...args) => nativeIpc.sendSync('multiorca:' + key, ...args),
  on: (key, fn) => nativeIpc.on(key, fn),
  removeListener: (key, fn) => nativeIpc.removeListener(key, fn)
}

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('multiOrcaWorkspaces', {
    report: (snapshot) => ipcRenderer.send('workspaces:report', snapshot),
    onSelect: (listener) => {
      const select = (_event, target) => listener(target)
      const channel = 'multiorca:workspaces:select'
      ipcRenderer.on(channel, select)
      return () => {
        ipcRenderer.removeListener(channel, select)
      }
    }
  })
}
